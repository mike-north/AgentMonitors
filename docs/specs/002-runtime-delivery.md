# 002 — Runtime, Delivery & Persistence

> **Status:** Draft
> **Depends on:** [000-principles.md](./000-principles.md), [001-monitor-definition.md](./001-monitor-definition.md)
> **Covers:** polling, source state, notify dispatch, event materialization, session projection, hook state, delivery lifecycle, daemon IPC, agent adapter contract, persistence schema

## 1. Overview

This document specifies how authored monitors become delivered work signals. It defines the runtime tick loop, monitor scheduling, event persistence, session-aware projection, hook state materialization, delivery claims, the daemon and IPC layer, the agent adapter contract, and the database schema.

### Why a dedicated runtime spec?

The repository's most important behavior lives here: not merely detecting change, but deciding when a detected signal becomes durable, whom it is projected to, and how it is surfaced to an active agent (PP1, PP4, AP1, AP3).

### Principles Satisfied

| Section                           | Principles              |
| --------------------------------- | ----------------------- |
| Tick loop and due scheduling      | PP1, PP4, PP6, AP3, BP1 |
| Notify dispatch                   | PP5, PP7, SP4           |
| Event persistence and snapshots   | SP3, SP5                |
| Session projection and hook state | PP4, AP1, BP2           |
| Daemon and IPC                    | PP4, AP3                |
| Agent integration (adapters)      | AP1, AP3                |
| Pending work storage              | AP2                     |

## 1.1 Post-Processing Pipeline Model

> **Status: target.** Every rule in this section is **target**, not current behavior. It names the
> conceptual stages an observation passes through on its way to delivery and fixes their order and
> the one structural seam between them. The current runtime (§2–§9) implements a subset of this
> model — `Observe → Notify (≈ Pace) → Materialize/Diff → Project → Deliver` — under different
> names and with the diff computed once per object rather than per recipient (§5.2). This section is
> the vocabulary the follow-on pipeline work builds on; individual stages are specified in detail by
> later target work and are introduced here only to lock the names, responsibilities, and order.
> This formalizes already-resolved decisions from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S1, §S4, §S5; ledger rows C6, C15, C43). It does **not** contradict any _current_ rule: the
> current object-level diff (§5.2) is the degenerate case of the per-recipient diff below, and
> "runtime owns diffing" (PP3, AP3, [003 §2.5](./003-source-plugins.md)) is reaffirmed, not changed.

### 1.1.1 The locked stage order

An observation flows through these stages, in this order (square brackets mark **optional** stages
that not every monitor uses):

```
Observe → [Compose] → Shape → Pace → ⟦per-recipient seam⟧ → Diff → Interpret → Deliver → [React]
```

| Stage         | Side of seam            | Responsibility                                                                                                                                                                                                                                                                             |
| ------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Observe**   | Shared                  | Acquire the current state of the watched thing on a cadence (poll/watch/ingest), or compose a trigger. Owned by the source ([003 §2](./003-source-plugins.md)); the runtime owns _when_ it runs (PP3, AP3).                                                                                |
| **[Compose]** | Shared, optional        | Assemble **one** observation from multiple source queries/calls into a single composite snapshot before anything downstream (capability C40; specified for the source side in [003 §2.6](./003-source-plugins.md)). Omitted when one call already yields the whole observation.            |
| **Shape**     | Shared                  | Deterministically filter / identify / group / compute / **render** the raw snapshot into a stable, token-efficient artifact (capabilities C3–C5, C21, C41, C42). Runs **before** Pace and **before** Diff so both operate on the shaped signal, never the raw source (C43).                |
| **Pace**      | Shared                  | Decide _when_ a shaped signal becomes a candidate for delivery — settle / deadline / immediate / scheduled-rollup (the runtime's notify timing, §4). One settle decision is made once for all recipients. A clock independent of observation cadence and of per-recipient delivery timing. |
| **Diff**      | **Per-recipient**       | Compute _what is new_ for **this recipient** relative to **that recipient's** baseline/cursor (capabilities C6, C43). The only useful diff is against a specific recipient's last-seen point, so this is the first per-recipient stage.                                                    |
| **Interpret** | Per-recipient           | Optionally produce a cheap, natural-language reading of the **per-recipient delta** (summarize / suppress / triage; capabilities C10/C11/C38). Optional by default; never on the critical path. Judges the _change_ against author criteria, never the recipient's private state.          |
| **Deliver**   | Per-recipient           | Hand the right, well-timed, durable packet to **this recipient** at an appropriate delivery lifecycle (§9). Different recipients may receive different packets (or none) from one monitor.                                                                                                 |
| **[React]**   | Per-recipient, optional | An executor agent (which **may be** the recipient itself) acts on the delivered packet. Out of the runtime's delivery contract today (NP2); named here only to fix its position in the order. Specified by later target work.                                                              |

### 1.1.2 The shared / per-recipient seam

> **Status: current (G10 complete).** The structural seam below — a single shared `monitor_events`
> artifact materialized once, then diffed **per recipient against each recipient's own baseline
> cursor** — is built (PR-A) and the right-of-seam stages now exploit it (PR-B): the `net` collapse
> ([§1.1.7](#117-baseline-strategy-per-recipient-diff-semantics-current)) is a **per-recipient
> claim-time** decision, and Interpret ([§1.1.8](#118-interpret-a-cheap-agentic-digest-via-the-users-own-ai-tool))
> runs **once per distinct per-recipient delta**. Two lead sessions at divergent stored baselines each
> receive an independently-spanned Diff (and net/Interpret result) from one shared observation, while
> co-registered recipients still share the single computation.
>
> Verified: the per-recipient baseline cursor `session_object_cursor`
> (`libs/core/src/storage/schema.ts`, denormalized `baseline_content` for prune-immunity) and the
> per-recipient delta `session_event_state.diff_text`. `RuntimeStore.insertEvent`
> (`libs/core/src/runtime/store.ts`) materializes ONE shared event, then for each projected lead
> session diffs the shaped artifact against that session's own cursor (seeding a first-time recipient
> to the pre-event state so a late joiner hears only changes after it registered); `markClaimed`
> advances a recipient's cursor to the artifact it was just shown. Durable writes stay before any
> Interpret await (the `ingest()` ordering invariant). Proven by
> `libs/core/src/runtime/per-recipient-diff.test.ts` (divergent-baseline fan-out, cursor
> restart-safety, session isolation, single-session backward-compat + legacy-NULL fallback,
> new-session seed).

The single most important structural fact in this model is the **seam** between Pace and Diff:

- **Everything LEFT of the seam (Observe … Pace) is computed ONCE and SHARED** across all recipient
  sessions, no matter how many recipients a monitor fans out to: one acquisition, one compose, one
  Shape/render, one Pace/settle decision. Nothing left of the seam may depend on recipient identity.
  A stage that branched on _which_ recipient is asking would have to run N times and would defeat
  the efficiency this seam exists to provide.
- **Everything RIGHT of the seam (Diff … Deliver) is PER-RECIPIENT**, because the only useful diff
  is against **that recipient's own baseline/cursor**. Two recipients that happen to hold the
  _identical_ baseline (and therefore would compute the identical span) MAY be deduplicated — the
  per-recipient work is multiplied only where baselines genuinely differ (capability C15).

**Cursors never move backward.** A recipient's cursor stands at the greatest event already surfaced
to it for that object, in the stable event order of
[§1.1.7](#117-baseline-strategy-per-recipient-diff-semantics-current) (persisted `created_at`, then
the private `monitor_events.sequence` tie-break). Delivery surfaces events out of that order — a
`high` event at `turn-interruptible` before an older `normal` or `low` one at idle (§9), or a
`post-compact` recap of older unread rows (§9.4) — so a claim may contain only events older than one
an earlier claim already showed. Such a claim leaves the cursor where it is; a claim moves it only to
an event later in the order, and a claim of the event it already stands at changes nothing. The next
per-recipient delta therefore always spans from the greatest event already surfaced, never replaying
a change the recipient has seen. The cursor stores that event's order position
(`baseline_event_created_at`, `baseline_event_sequence`, §15), so the comparison survives restarts and
does not depend on the event row being retained. When the baseline event is retained, its position is
re-read before each comparison, so a cursor moved by a writer that did not record positions is
compared at the event it actually holds. A cursor seeded from the state before the
recipient's first projected event has no position, and its first claim advances it.

> Verified: `RuntimeStore.advanceSessionObjectCursor` (`libs/core/src/runtime/store.ts`) compares the
> claimed event's position with the stored one inside the `UPDATE` predicate. Proven by
> `libs/core/src/runtime/monotonic-cursor.test.ts` (high before normal, low and recap after newer
> claims, repeated claims, restart between claims, equal-second tie-break in both claim orders, later-committed event with
> an earlier observation time, a cursor moved without its position) and
> `libs/core/src/storage/db.released-shapes.test.ts` (upgrade of a
> released cursor table).

**Deltas are computed at delivery (_current_, issue #881).** The delta stored when an event
materializes is provisional: it spans from where the cursor stood then, and the cursor moves only at
a claim. When a delivery is decided, the runtime **MUST** compute the delta of each snapshot-bearing
event it surfaces for the first time, walking each object's events in stable order:

- An event later than the cursor spans from the nearest earlier event surfaced by the same delivery,
  or from the cursor when there is none.
- An event the cursor has already passed spans from the nearest earlier event in the same delivery,
  or keeps its materialized delta. It **MUST NOT** be diffed backwards from the newer cursor.
- An event an earlier claim surfaced keeps the delta it was first claimed with, including when it is
  shown again after claim expiry (§7.1).

Previews, claims and reservations use the same computation. A claim **MUST** store in
`session_event_state.diff_text` exactly the deltas it rendered, except that an event another claim
surfaced first keeps that first delta. A reservation keeps its rendered
deltas and stores them at commit, even if another claim moved the cursor in between; release and
expiry store nothing. A reservation in flight does not count as shown, so a delivery decided
meanwhile still spans from the cursor. A normal or low reminder renders no deltas: its events' deltas
are computed when the claim is applied, for a later recap to show.

For example, with the cursor at `base` and `v1` claimed while `v2` is still settling, the next
delivery shows `v1 → v2`, not `base → v2`. If `v2` restores `base`, it shows `v1 → base`.

**A delta never starts from content the recipient was not shown (_current_, issue #882).** A polling
source records its first state without emitting it, so nothing precedes an object's first event and
the cursor is seeded with that event's own content. Until that event is surfaced to the recipient or
acknowledged, the content is unseen. A span that would start from it, including a `net` collapse that
folds the first event away, **MUST** carry no delta: the runtime stores an empty `diff_text` and does
not fall back to the shared one. The event itself is still delivered. For example, when the first
state is `tests: pass, lint: pass` and two changes make first the tests and then the lint fail before
a delivery, a diff could only show the lint change, so none is shown. An `incremental` step may start
from the first event when both are surfaced in the same delivery. The next delivery spans from the
state just shown. The same rule covers a collapse over rows that predate recipient deltas. Carrying
the source's own baseline content into the cursor, so that the full change can be shown, is
_target_.

> Verified: `RuntimeStore.deliveryDiffs` and `collapseNetForClaim` (`libs/core/src/runtime/store.ts`);
> `libs/core/src/runtime/delivery-diff-span.test.ts`.

This seam is what makes fan-out cheap: the expensive shared work (acquire, reduce, render, settle)
runs once; only the genuinely per-baseline work multiplies. It is the structural reason a single
monitor can serve a whole fleet without recomputing its observation per session
([capability study §S1](../product/monitoring-capability-exercises.md), ledger row C15).

> **Relationship to current behavior.** The runtime still computes a shared object-level diff once
> per object against the latest stored snapshot for `(workspacePath, monitorId, objectKey)` (§5.2,
> SP5) — that shared diff is retained on `monitor_events.diff_text` for `events list`/history display.
> On top of it (G10 PR-A), the materialized event is projected into each matching session (§6) and a
> **per-recipient** delta is computed against each session's own cursor, recorded on
> `session_event_state.diff_text`. A single session at the shared baseline (or sessions co-registered
> at the same point) reproduces the shared diff byte-for-byte — the degenerate case — while a session
> away for an hour and a session away for a day each hear the right span. This is an
> efficiency-and-correctness refinement over the prior single-shared-baseline diff, not a
> contradiction of it.

### 1.1.3 Three independent clocks

Pace timing, observation cadence, and per-recipient delivery timing are **three independent clocks**.
They compose and do not conflict: a source may observe every 30s, Pace may hold a high-urgency batch
for a 15s settle (§4.1), and an individual recipient may not be delivered to until its next
turn-boundary (§9). None of the three is derivable from the others.

### 1.1.4 Shape: deterministic derived facts

> **Status: current (G15).** This section is **current** behavior. It details the
> **Shape** stage of [§1.1.1](#111-the-locked-stage-order): the deterministic computation the runtime
> performs on a shared, post-Compose snapshot **before** Pace and **before** Diff. It is on the
> **shared** (left) side of the seam ([§1.1.2](#112-the-shared--per-recipient-seam)), so it runs
> **once** per observation regardless of recipient count. Formalizes a resolved decision from the
> monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S1, §S2 area C, §S3 Tier 1, E8; ledger row **C41**). The raw facts this stage consumes originate at
> the source/observation surface ([003 §2.7](./003-source-plugins.md)).
>
> Verified: `libs/core/src/runtime/shape.ts` (`computeDerivedFacts` — pure over `(snapshot, now)`,
> `now` injected, never an ambient clock) wired inside `materializeObservation`
> (`libs/core/src/runtime/service.ts` via `libs/core/src/runtime/shape-stage.ts`) before Diff. Proven
> by `libs/core/src/runtime/shape.test.ts` (fixed-`now` purity: a crossed threshold yields exactly
> `revealed`, one minute earlier none) and `libs/core/src/runtime/shape-stage.test.ts`.

The Shape stage **MAY** compute **derived / relative facts** from the raw observation
deterministically — facts the recipient would otherwise have to reason about, burning model tokens on
arithmetic and aggregation that has one correct answer. Computing them below the model is the point:
it is reproducible, cheap, and cannot hallucinate. (E8 records the status quo without this stage as
_"nearly 100% waste"_ — an agent doing timestamp and aggregate reasoning on every poll.)

A **derived fact** is a value computed by an author-declared deterministic rule over the shaped
snapshot (and the runtime-supplied `now`), surfaced in the rendered artifact (§1.1.5) so the
recipient reads a conclusion rather than recomputing it. The four motivating rule shapes from E8
(capability C41) are:

| Derived fact                | Deterministic rule (illustrative)                                                      | Raw inputs                     |
| --------------------------- | -------------------------------------------------------------------------------------- | ------------------------------ |
| **past due** / **due soon** | compare an item's `due` timestamp to `now` (and to an author-set "soon" horizon)       | a timestamp field + `now`      |
| **stalled**                 | a project all of whose tasks are blocked (no actionable next step)                     | the set of child task states   |
| **revealed**                | a deferred item whose defer-until threshold has now been crossed (`defer-until ≤ now`) | a defer timestamp + `now`      |
| **urgent**                  | a priority signal combined with deadline proximity crossing an author-set bound        | priority + a timestamp + `now` |

Rules for the derived-facts step:

- **Deterministic and reproducible.** A derived fact MUST be a pure function of the shaped snapshot
  plus the runtime-supplied `now` — the same inputs MUST yield the same fact every run. No model call,
  no network, no wall-clock read other than the injected `now`. This is what keeps the fact on the
  **shared** side of the seam (one computation serves every recipient) and out of the
  hallucination-prone Interpret stage.
- **`now` is the only time input, and it is injected.** Relative facts ("past due", "due soon",
  "revealed") are computed against the runtime-supplied `now` (the same `now` threaded to
  `observe()`, [002 §2](#2-runtime-tick-model)) — never an ambient `Date.now()` read inside the rule —
  so a tick is reproducible and testable with a fixed clock.
- **Author-declared.** Which facts to compute, and their thresholds (the "soon" horizon, the urgency
  proximity bound), are author configuration, not built-in policy — the rule set is part of the
  monitor definition's Shape declaration ([001 §5.1](./001-monitor-definition.md#51-shape-declaration-target)).
  A monitor that declares no derived facts gets none; this stage is **optional**.
- **Runs before Diff (and before Pace).** Derived facts are computed on the **shared** snapshot and
  baked into the rendered artifact (§1.1.5) **before** the per-recipient Diff, so that a fact
  _appearing_ or _changing_ (a task gaining an "urgent" marker, a "revealed" line showing up) is
  itself a diffable delta. Computing derived facts after the Diff would put recipient-independent work
  on the per-recipient side and defeat the seam.

> **Example (E8).** A `command-poll`-style monitor composes an OmniFocus whole-body snapshot
> ([003 §2.6–§2.7](./003-source-plugins.md)). Shape computes, for each task: `past due` when
> `due < now`, `due soon` when `now ≤ due ≤ now + 48h`, `revealed` when a previously-deferred task has
> `defer-until ≤ now`, and `urgent` when `priority = high ∧ due ≤ now + 24h` — all from the injected
> `now`, no model. The recipient is handed _"Ship the deck — urgent, due soon"_, never a raw
> timestamp it must subtract `now` from.
>
> **Test implication.** With a fixed `now`, a snapshot whose single task crosses its defer threshold
> produces exactly the `revealed` fact (and no other), and a snapshot one minute earlier produces
> none — proving the rule is a pure function of `(snapshot, now)` and reproducible run-to-run.

### 1.1.5 Shape: render to a stable artifact, then diff the artifact

> **Status: current (G15).** This section is **current** behavior when a monitor declares `shape`. It
> details the **render** half of Shape and pins its relationship to the **Diff** stage. Formalizes
> resolved decisions from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S1, §S2 area C/E, §S3 Tier 1, E8; ledger rows **C42** and **C43**). It refines, and does not
> contradict, the current object-level diff (§5.2): the current diff runs over `snapshotText` already;
> this names the artifact that `snapshotText` becomes once Shape renders it.
>
> Verified: `libs/core/src/runtime/shape.ts` (`renderArtifact` — byte-stable, sorted keys, facts in
> authored order) and `libs/core/src/runtime/diff.ts` (`renderShapeArtifact`); when `shape` is
> declared, `materializeObservation` (`libs/core/src/runtime/service.ts`) diffs the rendered artifact, not
> the raw source. Proven by `libs/core/src/runtime/shape.test.ts` (same shaped state → byte-identical
> artifact → no phantom diff; one crossed threshold → exactly one added `revealed` line) and
> `libs/core/src/runtime/shape-stage.test.ts` (the same, end-to-end through a runtime tick: identical
> raw source across ticks yields exactly the `revealed` line in the rendered-artifact diff).

After computing derived facts (§1.1.4), the Shape stage **MAY** **render** the shaped state into a
**stable, token-efficient, human-readable artifact** (markdown-ish text, **not** JSON), and the
runtime **MUST** then compute the **Diff** over that **rendered artifact**, never over the raw source
snapshot.

This pins the pipeline order concretely (capability C43):

```
Observe → [Compose] → Shape(compute facts → render artifact) → Pace → ⟦seam⟧ → Diff(of the rendered artifact) → …
```

Rules for the render-then-diff step:

- **Render is deterministic and stable.** The same shaped state MUST render to byte-identical text
  run-to-run: stable element ordering, stable field ordering, no transient fields (no embedded
  wall-clock unless it is a derived fact), no incidental whitespace churn. Instability here manifests
  downstream as phantom diffs (a delta with no real change), so determinism is a hard requirement, not
  a nicety. (This is the same stability the composite snapshot already requires,
  [003 §2.6](./003-source-plugins.md).)
- **The rendered artifact is the diff input.** The Diff stage (§5.2, and the per-recipient target Diff
  of §1.1.2) compares **this artifact** against the consumer's baseline. Because the artifact is shaped
  to diff cleanly, semantic deltas fall out as line-level changes for free: a newly-`revealed` task is
  a **new line**, a task becoming `urgent` is a **changed line**, a `past due` marker **appears** — all
  with zero recipient reasoning. The diff is cheap (line-level text) and semantic (the lines _mean_
  the derived facts).
- **Render is shared; the diff baseline is per-recipient.** Rendering is one shared computation (left
  of the seam, §1.1.2). The **baseline** the rendered artifact is diffed against is per-recipient
  (right of the seam): two recipients at different last-seen points see different spans of the **same**
  rendered artifact. Render once; diff that one artifact against each baseline (capability C15).
- **Why render before diff, not diff the raw source.** Diffing the raw source (a JSON body, raw CLI
  output) yields opaque, noisy deltas (a reordered key, a changed internal id) that do not correspond
  to anything the recipient cares about. Diffing the **rendered** artifact yields deltas that are
  exactly the meaningful changes, because the render already discarded the irrelevant and computed the
  derived facts. **Deterministic render is therefore a prerequisite for a useful diff** — it is why
  Shape MUST precede Diff.

> **Example (E8).** The OmniFocus snapshot renders to a markdown-ish overview — one line per task with
> its derived markers — explicitly **not** JSON. Between two ticks a deferred task crosses its reveal
> threshold: the rendered artifact gains one line, and the recipient is handed only that **delta** (a
> single new line), not the whole overview and not raw JSON to re-derive. A script could produce the
> rendered artifact today; the _monitor_ is what observes it on a tight loop and delivers **only the
> change**, cheaply and at low latency.
>
> **Test implication.** Rendering the same shaped state twice yields byte-identical text (no phantom
> diff); rendering a state with one task's defer threshold newly crossed yields an artifact whose diff
> against the prior artifact is exactly one added `revealed` line.

### 1.1.6 Author-declared payload form

> **Status: current (G15).** This section is **current** behavior. It names the
> **payload form** an author declares for a monitor — the form the shaped/diffed output takes when it
> is delivered — and the deterministic transform surface that produces a `structured` payload.
> Formalizes a resolved decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S5 item 5, §S2 areas C/G, E5/E8; ledger row **C46**). The authoring field is specified in
> [001 §5.2](./001-monitor-definition.md#52-payload-form-target); this section specifies its runtime
> meaning. It does not contradict any _current_ rule: today every monitor effectively delivers a
> `rendered`/`prose` payload (the textual diff + monitor body); the declared form generalizes that.
>
> Verified: `libs/core/src/runtime/transform.ts` (`applyPayloadTransform` — `jq` reshapes the
> delivered payload, a `cel` gate of `false` suppresses delivery entirely) wired into
> `materializeObservation` (`libs/core/src/runtime/service.ts`), and the stable exported `PayloadForm`
> type (`prose | structured | artifact | rendered`). Both evaluators are CSP/Workers-safe (no
> `Function`/`eval`): `jq-in-the-browser` and `cel-js`. Proven by
> `libs/core/src/runtime/transform.test.ts` (a `jq` projection yields the projected fields; a `cel`
> gate suppresses; a malformed transform fails validation) and
> `libs/core/src/runtime/shape-stage.test.ts` (the `structured`/`jq` reshape and `cel`-gate
> suppression end-to-end through a tick). The optional **Interpret** stage that `prose` invokes
> remains **target** ([§1.1.8](#118-interpret-a-cheap-agentic-digest-via-the-users-own-ai-tool), G14).

_Current_ (issue #891): an observation with `health` set is a source health signal
([003 §11.5](./003-source-plugins.md#115-failure-semantics-fail-open-as-a-health-signal)) and has no
content to shape. It is not rendered (§1.1.5) and no `jq`/`cel` transform or gate is applied to it: it
is delivered as it stands. A missing snapshot alone does not exempt an observation: a keyed-collection
change (003 §12) carries none, and the transform is applied to it with `null` as its input. Verified:
`libs/core/src/runtime/shape-stage.test.ts`, "source health signals".

_Current_ (issue #868): both transform languages load and run in the built CLI and in the built ESM
and CommonJS core, not only under a test runner's module interop. Verified:
`apps/cli/src/commands/jq-transform.integration.test.ts`.

A monitor's author **MAY** declare the **payload form** — the shape of what the Shape/Deliver pipeline
hands the recipient. The four forms are:

| Form             | What the recipient receives                                                                                  | When to choose it                                                                                                                                                    | Capability evidence |
| ---------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| **`prose`**      | A natural-language reading of the change (an Interpret summary, [§1.1.1](#111-the-locked-stage-order)).      | A human, or a high-level orchestrator agent, who wants to be _told_ the substance.                                                                                   | E1, E2              |
| **`structured`** | Machine-structured data the recipient computes over (the result of a declarative transform, below).          | A **computing domain agent** that must operate on values precisely; a prose digest would be **lossy** (E6 — a trainer needs sets/weights/RPE, not "good chest day"). | E5, E6              |
| **`artifact`**   | A handle to a derived external artifact (e.g. a produced-document URL), mechanics hidden from the recipient. | A reaction produced something out-of-band and only the result handle should be delivered.                                                                            | E3, E4              |
| **`rendered`**   | The stable, diffable text artifact of §1.1.5 (or its per-recipient delta).                                   | A recipient that **watches/reads** a status and wants only the change (E8).                                                                                          | E8                  |

Rules for the payload-form step:

- **Form is author-declared, not inferred.** The form is part of the monitor definition
  ([001 §5.2](./001-monitor-definition.md#52-payload-form-target)); the runtime does not guess it from
  the source. Omitting it preserves today's behavior (a `rendered`/`prose` textual delivery).
- **`prose` ⇒ Interpret may run; the other forms may skip it.** `structured`, `artifact`, and
  `rendered` are deterministic-floor forms that do **not** require the Interpret stage. `prose` is the
  one form that invokes Interpret (cheap agentic summary, [capability study §S4 C45](../product/monitoring-capability-exercises.md))
  — and even then Interpret stays optional and off the critical path ([§1.1.1](#111-the-locked-stage-order)).
  Choosing `structured` for a computing recipient is the explicit way to **skip a lossy digest** (E6).
- **`structured` is produced by a declarative transform over JSON.** When the form is `structured`,
  the author declares a **turnkey declarative transform/filter** — **`jq`** (extraction/reshaping) or
  **`cel`** (significance gate) — that the runtime evaluates deterministically. The transform operates
  over the **canonical JSON** form of the shaped snapshot: even when the author _thinks_ in YAML /
  toon / TOML, the predicate/transform surface is defined on JSON (the canonical interchange form),
  and the chosen output encoding (`json` / `yaml` / `toon` / `toml`) is a downstream serialization
  concern, not part of the predicate semantics. The two languages have distinct, non-overlapping
  roles: **`jq` reshapes** — its output is the reshaped JSON delivered as the structured payload;
  **`cel` gates** — it evaluates to a boolean, where `true` delivers the canonical (un-reshaped)
  shaped snapshot as the structured payload and `false` **suppresses delivery entirely**. A suppressed
  delivery is not silently dropped: the runtime records it as suppressed so it remains explainable
  ([§1.1.1](#111-the-locked-stage-order)). To both gate and reshape, use `jq` with an explicit
  condition in the filter expression.
- **The transform is on the shared side of the seam.** A `jq`/`CEL` transform is a deterministic
  reduction of the **shared** shaped snapshot, so it runs **once** (left of the seam,
  [§1.1.2](#112-the-shared--per-recipient-seam)), not per recipient. It is **not** arbitrary user code
  — it is a constrained, declarative expression language (this is what makes it a turnkey affordance
  rather than a sandboxed-execution surface, [capability study §S5a](../product/monitoring-capability-exercises.md)).

> **Example (E6 vs E8 — the two poles).** A workout monitor declares `payload: structured` with a `jq`
> transform that projects each set's `{ weight, reps, rpe }` and the session `heartRate` — the trainer
> agent receives the **numbers** it must compute weight adjustments from, never a prose digest that
> would destroy them. The OmniFocus overview monitor (E8) declares `payload: rendered` — its recipient
> watches the diffable artifact and wants only the changed lines. Same pipeline, opposite declared
> forms, chosen by "compute precisely on it" vs. "monitor it for change."
>
> **Test implication.** A monitor declaring `payload: structured` with a `jq` projection, evaluated
> against a fixed shaped snapshot, yields exactly the projected fields (and a malformed transform
> fails validation, [001 §5.2](./001-monitor-definition.md#52-payload-form-target)); the same snapshot
> under `payload: rendered` yields the §1.1.5 text artifact instead.

### 1.1.7 Baseline strategy: per-recipient Diff semantics (_current_)

> **Status: current.** The `baseline-strategy` field and its two modes (`incremental` / `net`) are
> implemented (roadmap G13). It specifies how the **Diff** stage
> ([§1.1.1](#111-the-locked-stage-order), [§1.1.2](#112-the-shared--per-recipient-seam)) spans a
> **catch-up span** when a recipient has missed several changes between deliveries. The two modes are
> parameterized by the `baseline-strategy` authoring field
> ([001 §3.7](./001-monitor-definition.md#37-baseline-strategy-current)). Formalizes a resolved
> decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S5.1; ledger rows **C6**, **C7**). The source/runtime diff split (PP3, AP3,
> [003 §2.5](./003-source-plugins.md)) is unchanged — the baseline strategy parameterizes the
> per-recipient Diff already named in §1.1.2, not a new diff surface. Default changed from
> `incremental` → `net` on 2026-06-19 (strategy-call decision, Refs #110).
>
> Verified (G10 PR-B, Refs #182; default-net, Refs #110): the `net` collapse is **per recipient at
> claim time**, not on the shared span. The shared `monitor_events` chain records **every**
> observation in order — the incremental substrate (Decision Q3, precise over cheap) — so an away
> recipient can be served a correct net delta against **its own** cursor. At claim,
> `RuntimeStore.collapseNetForClaim` (`libs/core/src/runtime/store.ts`, driven by
> `AgentMonitorRuntime.claimDelivery` in `libs/core/src/runtime/service.ts`) groups a recipient's
> unclaimed events per `(monitorId, objectKey, workspacePath)`; for a `net` monitor it delivers only
> the **newest** event per object — with its per-recipient `diff_text` recomputed as
> `buildDiff(cursor.baselineContent, newestArtifact, strategy)` (cursor → endpoint; strategy-aware
> as of issue #437 — structural for `strategy: json-diff`, `buildTextDiff`'s line-level diff
> otherwise, per [§5.2](#52-snapshots-and-diffs)), by the delivery-time rules of §1.1.2 — and records
> the older intermediates **claimed-but-suppressed** (`session_event_state.net_suppressed_at`):
> retained and explainable via `monitor explain` ([§10.7](#107-monitor-pipeline-diagnosis)), never
> delivered. Only intermediates no earlier claim surfaced are suppressed: a `post-compact` recap
> collapses over every unread event, including claimed-but-unacknowledged ones, and an older
> sibling that an earlier claim already rendered keeps no suppression marker and stays claimed and
> unread until acknowledged. It therefore still counts in later claims' `unreadCounts`. Likewise
> an endpoint that an earlier claim surfaced keeps the delta it was first claimed with when a
> later recap re-shows it; it is not recomputed against a cursor that claim already moved to it
> (#572; `libs/core/src/runtime/explain-net-suppressed.test.ts`). Which events a claim renders
> and claims, and where the cursor moves, are unaffected by either rule. `incremental` (explicit
> opt-out) delivers all in order, each spanning from the one before it (§1.1.2). The per-recipient cursor still advances to the newest claimed
> artifact (`markClaimed`) even when intermediates are suppressed.
> Collapse, claim marks, object cursor advances, the recap cursor for a recap, and any deadline
> clear for a presented truncated post commit in one transaction. A failure rolls them all back.
> Hook state is refreshed after the commit. Doctor and monitor explain count suppressed
> intermediates separately from unread, claimed, and acknowledged rows.
> The monitor's `baseline-strategy` is persisted on each `monitor_events` row (`baseline_strategy`)
> so the claim-time decision needs no monitor re-scan.
> Tested by `libs/core/src/runtime/net-per-recipient.test.ts` (away-across-N → one net delta + 2
> suppressed; `incremental` contrast; missed-nothing degenerate; shared-chain keeps all N),
> `libs/core/src/runtime/json-diff-wiring.test.ts` (net-collapse recomputation renders
> structurally and survives a persistence round-trip, issue #437),
> `libs/core/src/runtime/service.test.ts` ("baseline strategy (G13, 002 §1.1.7)" — omitting ≡
> `net`, explicit `net` → 1 delta, explicit `incremental` → N ordered deltas; rollup
> not-due/due-path parity tests), and
> `libs/core/src/runtime/object-consolidation.test.ts` (canonical 15-saves → 1 delta end-to-end;
> two objects → two deltas in one envelope; incremental opt-out → N deltas). The full
> per-recipient-baseline seam — two recipients at **divergent** stored baselines each receiving an
> independently-spanned net Diff — is **current** (G10 complete).

A **catch-up span** is the set of shaped observations that accumulated for a monitor between a
recipient's last-seen baseline and the current delivery point. When a recipient has been away for
multiple observation cycles, its catch-up span may contain several intermediate observations.

The `baseline-strategy` field declares how the runtime's per-recipient **Diff** stage processes
this span:

| Strategy            | What the recipient receives for a catch-up span                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`net`** (default) | A **single before/after delta** representing _where things stand now_ versus the recipient's baseline — intermediate observations between delivery windows are collapsed into the endpoint difference. A recipient that missed _N_ shaped observations receives **one** delta. Multiple objects changing in the same window each produce their own before/after event in the same claim envelope (per object, not per monitor). |
| **`incremental`**   | Each intermediate observation since the recipient's baseline, **in order** — a play-by-play of every change step. A recipient that missed _N_ shaped observations receives _N_ deltas, sequentially.                                                                                                                                                                                                                            |

**Semantics of each strategy:**

- **`net` (default).** The runtime collapses the catch-up span per object: it compares the shaped
  state at the _delivery point_ against the recipient's baseline and delivers a single net delta.
  Intermediate observations — edits, reverts, re-edits — are absorbed; only the endpoint difference
  surfaces. This is the standard delivery contract: one before/after delta per changed object per
  notification window, with zero reasoning in the daemon (2026-06-19 strategy-call decision,
  Refs #110). The envelope may carry multiple events when multiple objects changed. Shared spec
  documents (E2; capability C7 "size/shape the change to the span") are the archetypal fit: an
  agent that missed several editing bursts wants "what does the spec look like now vs. what I was
  building against."

- **`incremental` (explicit opt-out).** The runtime delivers each observation in the catch-up span
  individually and in the order they were materialized. The recipient sees the full play-by-play.
  This is appropriate when the _sequence_ of changes carries meaning — when a recipient needs to
  know not just the final state but how things evolved. Comment threads (E1; capability C6) are a
  natural fit: each reply is a discrete step. Declare `baseline-strategy: incremental` explicitly
  when the full ordered history matters.

**Default is `net`.** A monitor that omits `baseline-strategy` **MUST** behave as `net`. This is
the default because:

1. It is the standard per-object consolidation contract: one before/after delta per changed object
   per notification window, the most useful signal for the vast majority of monitors.
2. Authors who want the full ordered history must declare it explicitly — `incremental` is an
   intentional opt-in to the more verbose delivery mode.

**Interaction with the shared / per-recipient seam.** The baseline strategy is a per-recipient
concern: it governs how the Diff stage (right of the seam, §1.1.2) processes a specific
recipient's catch-up span. It does **not** affect the shared side of the seam (Observe, Shape,
Pace run once, unchanged) — the shared `monitor_events` chain records **every** observation in order
regardless of strategy (the incremental substrate, Decision Q3). The `net` collapse is applied **per
recipient at claim time**: when a recipient claims its unclaimed catch-up span, its events are
grouped per `(monitorId, objectKey, workspacePath)` and, under `net`, only the newest event per
object is delivered (its delta recomputed against **that recipient's** cursor → endpoint), with the
older intermediates recorded **claimed-but-suppressed** (retained and explainable via `monitor
explain`, §10.7 — never delivered, never a silent drop). Two recipients of the same monitor at
different baselines each receive their own collapsed span. A within-tick burst that emits several
observations for one object collapses the same way (the newest of the burst is the surviving net
delta for an away recipient).

**Event order and equal-time endpoints.** Event delivery, `net` endpoint selection,
claimed cursor advancement and event listings order by persisted observation `created_at`
first, then private SQLite `monitor_events.sequence`. Observation timestamps remain second-precision;
this does not recover discarded millisecond observation ordering. The sequence resolves
only equal persisted timestamps by committed materialization order across writers. A
later insertion with an earlier observation timestamp does not displace a newer-observed
endpoint, unless the system clock stepped back.

Everything the monitor had stored or held when a poll started was observed before that poll, whatever the
clock says. So when a poll starts, the runtime notes the last stored event and the observations held or
retained for a retry (§2.7). If one of them, for the same object, has a later observation time than the poll's start, the clock stepped back
(§2.1), and the new observation **MUST** take that later time as its observation time. Its event then orders
after the earlier one by sequence. A watched batch is compared with everything stored, held or retained when it is
admitted. The time is set at admission, so it survives a hold (§4), a restart and a retained retry (§2.7), and
a policy-edit drain (§4.6) orders held observations by it. `acquired_at_ms` keeps the clock's own reading, and
notify deadlines use the clock, never the raised time. Work that another process stores or holds while a slow
poll runs is not compared: that poll's older result keeps its own time. Without a clock step no observation
time changes.

For example, state A is observed at 09:00:00, the clock steps back five seconds, and the next poll starts at
08:59:55 and returns state B at 09:00:03. Both events have `created_at` 09:00:00, B is the `net` endpoint, and
the next delta starts from B. `runtime/clock-step-back.test.ts` checks fast and slow polls under both baseline
strategies, a restart during the hold, a retained retry, a watched monitor with and without retained work, and an overtaken slow poll.

Public event IDs and the ordering-related `MonitorEventRecord` fields are unchanged;
the record also carries the separate acquisition field described in §9.1.

The pure collapse decision consumes candidates already in canonical equal-time order.
Store pending/unread queries establish this order; preview filtering and transport caps
preserve it. The mutating `collapseNetForClaim` boundary reloads authoritative records
by candidate ID and orders them from SQLite before choosing endpoints, including mixed
urgency concatenations and externally supplied arrays. Unknown or duplicate IDs fail
before mutation; caller-modified artifacts do not override persisted content. Raw shared
candidate records retain that representation, including `listEvents(session)` records
that carry optional delivery state with a shared diff. Only a delta different from the
shared event requests a recipient delta view: the return value uses the **requested
session's current persisted projection**, not supplied delta text.
This preserves incremental/single-net views and refreshes stale re-anchored deltas without
falling back to shared history. Optional delivery state is refreshed independently when
requested; its presence never changes the delta representation. If the event has no
projection for that session, existing raw-event behavior remains; this ordering boundary
does not add a new authorization model. Preview, actual
claim and cursor advancement use the same ordering contract.

Event sequence allocation occurs within existing event/projection/cursor/snapshot
atomicity. Its transactional migration preserves all row fields, public IDs, logical
references and explicit indexes/triggers. As for snapshots (§5.2), current hidden rowid
is the legacy bootstrap policy, not reconstructed lost chronology. Rollback leaves no
committed position, deletion does not reuse committed positions, and VACUUM/reopen
preserve them. No observation-history or source-frontier contract changes are implied.

**Interaction with Pace modes.** The baseline strategy is independent of the Pace mode. A `net`
strategy on a `debounce` monitor still settles first (Pace), then collapses the catch-up span for
delivery (Diff). A recipient that was live for every settled observation and never missed a window
receives a zero-span catch-up regardless of strategy — `incremental` and `net` are identical in
this degenerate case (no intermediate steps to collapse).

> **Cross-references:** [001 §3.7](./001-monitor-definition.md#37-baseline-strategy-current)
> for the authoring field; capability study C6 (per-agent what's-new), C7 (size-to-span), E1 and
> E2 (the two motivating contrasts); §S5.1 (original decision: default incremental); 2026-06-19
> decision memo in #110 (default flipped to net).
>
> **Test implication.** A monitor that omits `baseline-strategy` (or declares `net`) and a
> recipient that missed three observations receives **one** net delta equivalent to diffing the
> baseline snapshot against the final observation's snapshot. A monitor with
> `baseline-strategy: incremental` and a recipient that missed three observations receives three
> deltas in order. In both cases a recipient that missed nothing receives the standard single-step
> delta — `incremental` and `net` are behaviorally equivalent when the catch-up span contains
> exactly one observation.

### 1.1.8 Interpret: a cheap agentic digest via the user's own AI tool

> **Status: current** (G14, Refs #178). The rules in this section are implemented behavior. It
> details the **Interpret** stage of [§1.1.1](#111-the-locked-stage-order): the optional, cheap,
> agentic reading of the **per-recipient delta** that runs **after** the per-recipient Diff and before
> Deliver, on the **per-recipient** (right) side of the seam
> ([§1.1.2](#112-the-shared--per-recipient-seam)). It is invoked **only** when the author declares
> `payload.form: prose` ([001 §5.2](./001-monitor-definition.md#52-payload-form-target),
> [§1.1.6](#116-author-declared-payload-form)); the other three forms skip it. The stage is disabled
> unless an `InterpretAdapter` is injected into `AgentMonitorRuntime`, so the default (no adapter)
> behavior is the degenerate, fully-backward-compatible case. Formalizes a resolved
> decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S4, resolved §S5 item 3; ledger rows **C45/C10/C11/C38/C12**, with E5 as the flagship — the first
> scenario where this stage _is_ the product, not a layer above the deterministic floor). It does
> **not** contradict any _current_ rule: today every monitor delivers its textual diff with no agentic
> reading, so Interpret being absent is the degenerate (and default) case, and the runtime's existing
> deterministic `structured`-`cel` gate ([§1.1.6](#116-author-declared-payload-form)) is the
> _deterministic_ sibling of the _agentic_ gate below — they are distinct stages, not competitors.

The runtime **MAY**, for a `prose`-form monitor, run an **optional Interpret stage** that produces a
**cheap, natural-language digest** of the per-recipient delta — and, optionally, applies an **agentic
significance gate** that suppresses delivery when the change is not substantive (capabilities
C10/C11/C38). Interpret is the one stage that invokes an AI model; everything left of it is
deterministic.

**Rules for the Interpret stage:**

- **Optional, and never on the critical path.** A monitor that does not declare `payload.form: prose`
  gets no Interpret stage; the deterministic-floor forms (`structured` / `artifact` / `rendered`,
  [§1.1.6](#116-author-declared-payload-form)) deliver without it. Even for a `prose` monitor,
  Interpret is best-effort: an Interpret failure (the tool is missing, errors, or times out) **MUST
  NOT** drop the underlying delta — the runtime falls back to delivering the deterministic
  `rendered` artifact of §1.1.5 (degrading to today's behavior) and records the Interpret failure as
  explainable (below). Delivery correctness never depends on a model call succeeding (PP4, AP3).

- **Runs after Diff, on the per-recipient delta.** Interpret consumes the output of the per-recipient
  Diff ([§1.1.2](#112-the-shared--per-recipient-seam)) — _what is new for this recipient_ — never the
  raw source snapshot and never the whole shared artifact. Because it is right of the seam, an
  Interpret call **MAY** be deduplicated across recipients that computed the **identical** span
  (capability C15), but otherwise multiplies per genuinely-distinct baseline. It is sized to the span:
  a one-line change yields a one-line digest (C10).

- **Judges the change against author criteria, never the recipient's private state.** Interpret may
  classify the delta against **author-supplied criteria and reference data** ("is this a question I
  must answer?", "is the sender on the VIP roster?" — C38, the multi-class triage of E5; C11 is its
  binary passing-vs-notify case). It **MUST NOT** depend on the receiving agent's private runtime
  context — the same stable boundary the capability study fixed across E2 and E5
  ([§S2 area F](../product/monitoring-capability-exercises.md)). This keeps Interpret a pure function
  of `(delta, author criteria/data)` and therefore portable across recipients and explainable in
  isolation.

- **Runs via the user's own installed AI tool — Agent Monitors ships no model and holds no
  credentials.** The digest/gate is produced by **shelling out to whatever AI CLI the user already
  has installed** (e.g. `claude -p …`, resolved §S5 item 3 / C45). This is a first-class
  **trust/compliance principle**, not merely an implementation detail: summarization runs through the
  user's _existing_ tooling, so the deployment **inherits the user's existing data-governance and
  egress posture by construction**. Agent Monitors never becomes a model vendor or a
  data-exfiltration surface — it senses and routes; the user's own tool reads. (Distinct from the
  heavy executor of the [React] stage, which is likewise the user's own agent, [§S4](../product/monitoring-capability-exercises.md).)

- **The tool invocation is host-agnostic, behind an adapter interface — never in the runtime core.**
  Which AI tool to invoke, the command string, and how to pass the delta in / read the digest out are
  **host-specific** and **MUST** live behind an adapter boundary, exactly as Claude-specific hook
  names and transcript behavior live in the Claude adapter (`libs/core/src/adapter/claude.ts`) and
  never in the runtime core (the host-agnostic-core invariant, §11.1, AP3). The runtime core owns
  _when_ Interpret runs (after Diff, before Deliver), _whether_ it runs (the `prose` gate), and the
  recording of its decision; an adapter owns _how_ the user's tool is invoked. A new host that wires a
  different AI CLI is a new adapter, not a change to the core. Where the digest is a delivery-transport
  concern, see [006](./006-agent-integration.md).

- **The agentic significance gate is distinct from the deterministic `cel` gate.** Two suppression
  mechanisms exist and **MUST NOT** be conflated:

  | Gate                          | Stage / side of seam                              | Decides by                                                | Suppresses when                                |
  | ----------------------------- | ------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------- |
  | **`cel` significance gate**   | Shape / `structured` payload, **shared** (§1.1.6) | a deterministic boolean predicate over canonical JSON     | predicate is `false`                           |
  | **Agentic significance gate** | Interpret, **per-recipient** (this section)       | cheap model judgment of the delta against author criteria | the change is judged not substantive (C11/C38) |

  The deterministic `cel` gate runs **once** on the shared shaped snapshot and is reproducible and
  hallucination-free; reach for it whenever the "is this substantive?" decision can be expressed as a
  predicate (it is cheaper and auditable). The agentic gate exists for the **irreducibly agentic**
  judgments a predicate cannot express — "is this Slack mention a question I must answer vs. idle
  chatter?" (E5) — and runs per-recipient inside Interpret. An author **MAY** use both: a deterministic
  `cel` pre-filter on the shared side, then an agentic gate on what survives, per recipient (the
  "deterministic-first, agentic-second" pattern of [§S2 / E5](../product/monitoring-capability-exercises.md)).

- **Every suppress/deliver decision is recorded and explainable.** When Interpret suppresses (the
  agentic gate fires) or delivers, the decision and its reason **MUST** be recorded so that **"why
  nothing fired" is inspectable** (capability C12 — the silent-failure-honesty invariant). Because the
  Interpret decision is **per-recipient** (right of the seam), it is recorded on the per-recipient
  delivery/projection surface (`session_event_state` projection, surfaced by the
  projection-and-delivery stage of `monitor explain`, §10.7) — **not** the shared, tick-level
  `observation_history` (§15), which records the _deterministic_, pre-seam outcomes (`triggered` /
  `suppressed` / `no-change` / `no-files-matched` / `errored` / `rebaselined`) and where the deterministic `cel`-gate
  suppression already lands. A recipient (or its operator) **MUST** be able to ask the pipeline why a
  delta did or did not surface for that recipient and receive the recorded Interpret verdict
  (deliver / suppressed-as-not-substantive / interpret-failed-fell-back), never silence. An agentic
  suppression is a deliberate, recorded outcome — never a silent drop.

> **Example (E5 — Interpret is the product).** A chief-of-staff monitor watches a Slack mention stream
> with `payload.form: prose`. Shape deterministically pre-filters to mentions of the principal and does a
> reference-data VIP-roster lookup (a `cel`/`jq` step, shared, no model). On what survives, Interpret
> runs the user's own `claude -p` per recipient to classify the delta against the author's criteria:
> _passing chatter_ → the agentic gate suppresses (recorded as suppressed-not-substantive, C11/C12);
> _a question, VIP involvement, or an action item_ → a one-line digest is delivered (C10/C38). Agent
> Monitors supplied no model and saw no credentials; the principal's own Claude install read the
> message, inheriting their org's data-governance posture.
>
> **Test implication.** With the user's AI tool stubbed by a deterministic fake adapter (host-agnostic
> boundary, §11.1): a delta the fake classifies "passing" produces **no** delivery and a recorded
> per-recipient suppression reason retrievable via `monitor explain` (§10.7); a delta classified
> "question" produces a `prose` delivery whose digest is the fake's output. A monitor **without**
> `payload.form: prose` never invokes the adapter at all. When the fake adapter throws, the recipient
> still receives the §1.1.5 `rendered` artifact (best-effort fallback) and the Interpret failure is
> recorded as explainable — proving delivery never depends on the model call succeeding.

**Interpret runs at materialize on the per-recipient single-event delta — the common case
(Decision Q4).** Interpret is invoked on each per-recipient delta as it materializes (after the
per-recipient Diff, before Deliver), deduplicated across recipients that computed the **identical**
delta and multiplied per genuinely-distinct baseline. A later claim-time `net` collapse
([§1.1.7](#117-baseline-strategy-per-recipient-diff-semantics-current)) re-diffs the surviving
delta against the recipient's cursor → endpoint, but it **does not re-invoke the adapter** unless the
collapsed delta string differs from what was already interpreted (the recorded digest stays valid for
an unchanged delta). This keeps Interpret off the claim critical path: the common case (a recipient
whose per-recipient delta is a single materialized event) carries its already-computed digest into
delivery, and only a genuinely-changed collapsed delta would warrant a fresh reading.

Verified (G10 PR-B): per-recipient distinct-delta dedup is implemented in `runInterpret`
(`libs/core/src/runtime/service.ts`) — it groups projected sessions by their distinct
`session_event_state.diff_text` and invokes the adapter once per distinct delta, recording the
verdict on every session in that group. Proven by
`libs/core/src/runtime/net-per-recipient.test.ts` (two recipients at **divergent** baselines → adapter
invoked **twice**, distinct digests recorded per session; **identical** baselines → invoked **once**,
verdict fanned).

Verified: `libs/core/src/adapter/interpret.ts` — `InterpretAdapter` interface and
`createClaudeInterpretAdapter` (the host-specific `claude -p` argv-only invocation, behind the
adapter boundary); `libs/core/src/runtime/service.ts` — `interpretMaterializedObservation` invokes the stage only
for `payload.form: prose` and only when an adapter is injected, `runInterpret` records each
per-recipient verdict and falls back on failure; `libs/core/src/runtime/store.ts` —
`recordInterpretDecision` plus the `notInterpretSuppressed` delivery exclusion;
`libs/core/src/storage/schema.ts` / `db.ts` — the `session_event_state.interpret_decision /
interpret_reason / interpret_digest` columns (additive migration). Proven by
`libs/core/src/runtime/interpret-stage.test.ts` (proof criteria a–e: prose-only invocation,
substantive→deliver-with-digest, not-substantive→no-delivery-with-explainable-reason,
tool-throws→rendered-fallback-recorded, no-adapter→no-AI-call) and
`libs/core/src/adapter/interpret.test.ts` (the concrete adapter's argv/stdout contract).

## 2. Runtime Tick Model

For each runtime tick, the implementation **MUST**:

1. scan the supplied monitors directory for `**/MONITOR.md`
2. parse valid monitor definitions and collect parse errors separately
3. resolve each parsed monitor's `source` name against the source registry
4. skip a parsed monitor that references an unknown source, and report it (§2.5)
5. validate the source-specific `watch` config (minus `type`) with `validateWatchScope`; skip invalid config before scheduling, observation, notify processing, or admission, so a rejected config records no drop and queues no retry
   5a. drain the monitor's retained materialization work oldest admission first, and skip the rest of the monitor's evaluation while any of it remains (§2.7)
6. determine whether the monitor is due to run
7. call the source's `observe()` method with: the monitor's `scope`, the monitor's previously persisted source state if any, the runtime-supplied `now` timestamp
8. route returned observations through notify dispatch
9. materialize emitted observations as durable events, queue failed envelopes, and persist updated source/notify state in one immediate transaction
10. report emitted ids and errors from the committed result
11. refresh hook state for sessions in the affected workspace

A materialization failure rolls back that envelope's event/projection/cursor/snapshot transaction.
Earlier successful siblings remain events; the failed envelope and every later sibling enter the
bounded outbox before source/notify state advances, when the outbox can retain that whole ordered
suffix (below). If the outbox write or the state write fails, the outer transaction rolls back the
batch and retains the prior source baseline. Interpret and the audit rows other than an
unretained failure's `errored` outcome run best-effort only after that durable boundary.

#### Admission outcomes when the outbox cannot retain a suffix

_Current._ Every observation a span dispatches **MUST** reach exactly one durable outcome,
committed in the same transaction as the span's source/notify state:

1. a materialized event (with every recipient projection, cursor seed and snapshot);
2. a queued retry in the bounded outbox; or
3. an `errored` `observation_history` row whose error says why the observation was not retained.

The outbox can retain a failed observation only together with its whole ordered suffix: the
failed envelope and every later sibling. The suffix is retainable when every envelope in it is
inside the outbox's plain-data domain and all of it fits the monitor's remaining capacity
(256 rows / 8 MiB per workspace/monitor, terminal rows included; see
[retained observations](#retained-observations)). The runtime decides this inside
the admission transaction, before it writes to the outbox:

- **Retainable.** The suffix is queued in order, as above.
- **Not retainable.** Replaying the span would fail the same way, so holding the baseline would
  stop the monitor permanently. Instead, the failed observation gets an `errored` row in the
  admission transaction. Its error is the materialization error followed by
  `Not retained for retry:` and the reason: either the outbox capacity is exhausted (records and
  bytes needed vs remaining), or the envelope, or a later sibling in its suffix, is not
  serializable for the outbox. The row also names which observation was lost (see
  [`observation_history`](#observation_history)). Admission then continues with the next sibling. Nothing older is queued ahead of
  it, so materializing it cannot reorder the span. A later failure in the same span is decided
  the same way, for its own suffix.
- **Never part of a suffix.** The runtime never queues part of a suffix: a later sibling would
  then materialize ahead of an older queued observation.

The source baseline advances once every observation has an outcome. Writing an `errored` row is
a storage write like any other: if it fails, the span rolls back and the baseline is held. A
transaction-wide failure (below) still rolls back the whole span. So does a storage failure of the
outbox or state write. Neither is a refusal decided in advance, so both keep the prior baseline
for replay. No ingest path drops an observation silently. The tick result's
`erroredObservations` and the watcher's `onError` report the failure. `monitor history` lists the
committed `errored` row.

A dropped observation **MUST NOT** be less visible than a retained one. One rule covers every
observation the runtime could not keep, so every kind of loss is a _drop_ with the same identity:

- an observation the outbox could not retain (above), whose row's error ends in
  `Not retained for retry: <reason>`;
- an observation a debounce or rollup hold refused because it cannot be serialized (§4.7), whose
  row's error is the refusal's own message; and
- the observation of a terminal retry an operator skipped (§2.7, "Operator repair"), whose row's
  error is the retry's last error followed by `Retry skipped after <n> failed attempts[: <reason>].`

Every such row is written by one recording function (`RuntimeStore.recordObservationLoss()`,
internal), with the same drop identity (see [`observation_history`](#observation_history)). A
drop or a refusal is written inside the admitting span's transaction, at the lost observation's
place in the span's order; a skip, inside the skip's own transaction (below). An outbox drop is recorded where its materialization failed. A refusal
is recorded after the dispatched events of observations older than it: held work flushed in the
same dispatch and siblings that arrived before it and went straight to materialization. That
includes the observations a debounce batch held when the refusal was made, if an escalation later in
the same dispatch flushes the batch (§4.1): the flushed batch keeps arrival order, so the refusal is
recorded after those held observations and before the ones held after it. It is recorded before the
events of siblings that arrived after it. If a retained suffix began before a
refusal's place, the refusal is recorded after that suffix is queued, so that no retry of an older
sibling counts as later than it. A later sibling inside that suffix then does not supersede it
either; that errs toward reporting. A refusal's place counts only the dispatched envelopes that
survive the verify-artifact ownership filter (§2.8): a held artifact dropped at emission neither
precedes nor follows it, so a newer event of its key still comes after it. A drop stays
_outstanding_ until it is _superseded_, and only these outcomes supersede it:

- **A drop with an object key** (the observation's `objectKey` was a string) is superseded by a
  later event of the same monitor id, in the same workspace, for exactly that object key. An event
  of another monitor or another workspace for the same key does not supersede it. "Later" means
  the event's observation was **admitted** after the drop, not merely committed after it.
  Admission order is the `monitor_events` materialization order: an event materialized in its
  admitting span takes its `sequence` there, and a retained observation reserves the next position
  of the same AUTOINCREMENT counter when its retry is queued (`admissionSequence`), which its
  event keeps when the retry completes. The drop row records that counter's high-water mark inside
  the admission transaction, and only an event whose admission position (`admission_sequence`,
  else `sequence`) is above it counts. So a later sibling in the dropping span, a later span and a
  rollup or debounce flush count, and so does a retry admitted after the drop (a later sibling of
  the dropping span that was retained, or a later span's) once it completes. A retry admitted
  before the drop carries older state for the key and never supersedes it, even when it completes
  after the drop. An event's `created_at` is observation time, which a flush or retry carries over
  from the original observation, so it cannot order events against the drop.
- **A drop without an object key** is superseded by a later span of the same monitor in the same
  workspace that materializes at least one event and drops nothing: a later `triggered` batch row
  whose `notRetainedCount` and `notHeld` are both absent or zero, ordered after the drop row by
  `(created_at, id)`. The dropping span's own batch row carries its counts, so it never supersedes
  its own drops.

Held work counts when it is flushed, because a hold does not reserve a materialization position.
An observation held before a drop and flushed in a later span therefore supersedes a drop of the
same key. Within the dropping span itself, a flush in the same dispatch orders the held observations
by arrival, as described above, so one held before a refusal does not supersede it.

A terminal retry that an operator **skips** (§2.7, "Operator repair") is recorded as the same kind
of outstanding drop, through the same recording function and the same `errored` row, and is
superseded by the same rules with one difference: its high-water mark is the retry's own admission position (`admissionSequence`), not
the counter at the time of the skip. The observation was admitted when the retry was queued, so
retained work admitted after it, which carries newer state for the key, supersedes the loss when
it completes; a retry queued before positions were reserved uses the counter at the skip instead.
Its `observationData` is `{ error, skipped: true, retryId, objectKey?, title? }`: `error` is the
retry's last error followed by `Retry skipped after <n> failed attempts[: <reason>].`. The reason
is at most 200 characters after trimming (a longer one refuses the skip, [005](./005-cli-reference.md)
`monitor retry`), so the note always fits the 1,024-character cap in full; the last error takes
the rest and, when it does not fit, is shortened and ends in `…`. `objectKey`/`title` follow the
same safe-text rule. It has no `position` or `spanSize`, since the retry outlived the span that admitted it.

Nothing else clears a drop: not a `no-change` (or `no-files-matched`) tick, not a debounce or
rollup hold (`suppressed`), not an observe failure, not a later span whose only failure was
retained, not a later span that materializes events only for other keys, and not a daemon restart.
Every drop is counted separately, so one superseded drop does not clear another. While a drop is
outstanding:

- `explainMonitor`'s materialization stage is `failure` (§10.7), so its verdict fails;
- `doctorReport` attaches `unretainedObservationLoss` to that monitor's rollup: the outstanding
  count, across every kind, and the newest outstanding drop's time, error, position, span size,
  `objectKey` and `title`. A refusal or a skipped retry records no position or span size. `doctor` fails that monitor's check with the reason ([005](./005-cli-reference.md)
  per-monitor rollup).
- When the monitor has no one unambiguous parsed definition (its definition was removed, fails to
  parse, or its id is duplicated), the loss goes to that id's entry in `orphanedMonitorWork`
  instead (`monitorKind: "persistent"`), beside any retained work, with the same per-id rule as
  retained work: a duplicated id's rollups omit it and its one orphan group carries it. A parsed
  definition that fails validation keeps the loss on its rollup. That includes a definition whose
  source config the preflight (§2.0) now rejects: the preflight runs before admission, so the
  rejected config records no new drop and queues no retry, and the drop it already has stays
  outstanding until an observation made after the config is corrected supersedes it. `monitor
explain` reports that drop as a `failure` materialization stage after the definition failure,
  which stays the verdict.
- An ephemeral monitor ([007 §4](./007-agent-facing-interaction.md)) has no definition file, so it
  has no rollup. While it is `active` its loss and retained work are attributed to it in
  `ephemeralMonitorWork` (with its declaring `sessionId`), not reported as orphaned. If its
  persisted scope is now rejected by the source's preflight (the check every tick applies), the
  group also carries `validationError`: the tick skips the watch, and an ephemeral scope cannot be
  edited, so nothing it owes can clear. Cancelling the watch and declaring it again with a valid
  scope restores observation, but the new declaration gets a new id: this id's outstanding loss
  and retained work stay reported under its retired id, as below. The field is absent while the
  scope is accepted. Once it is cancelled or reaped it is _retired_: its outstanding loss and
  retained work stay visible in `orphanedMonitorWork` with `monitorKind: "ephemeral"`, as a
  removed definition's do, the retained work until it completes or is skipped (§2.7). A retired
  ephemeral monitor never observes again, so nothing supersedes its drop; it stays outstanding.
- `doctor` fails a `dropped-observation:<id>` check for each of these cases, so the loss never
  disappears with its definition or its declaration.

Both read the durable rows through `RuntimeStore.outstandingUnretainedObservationLoss()`
(internal), so the answer is the same with or without a daemon and across restarts. The lookup
runs on every doctor and explain call, so it is indexed: a partial index on drop rows, an
`observation_history (monitor_id, workspace_path, result, created_at, id)` index for the later
span, and a `monitor_events (monitor_id, workspace_path, object_key, sequence, admission_sequence)`
index for the later event, all created by the additive schema migration.

For example, 600 observations with a native `RAISE(ABORT)` on the 300th leave a 301-record suffix,
which no empty outbox can hold. The span commits 599 events, one `errored` row naming capacity, and
the advanced baseline. The next tick observes newer input. A BigInt payload fails event persistence
and is outside the outbox domain: that one observation is `errored` and its siblings materialize.

The same rule applies to the poll path (`ingest()`), the watch path (one yielded batch is one
span, §2.4), and the held-work flush (`flushHeldNotifyWork()`): the not-due rollup window check
(§4.4) and a flush while the source fails (§2.6). For that flush, the notify state that clears
the hold (`pendingRollup` or `pendingDebounce`) commits in the same transaction as the flushed
span. A flush that rolls back leaves the whole batch held, records a best-effort `errored` row,
and reports the error on the tick result. The next tick that reaches the hold retries it: the
next window check for a rollup batch, the next due tick for a debounce batch (§2.6).

Verified by `libs/core/src/runtime/unretainable-suffix-admission.test.ts`: a capacity overflow on
the poll path, with its drop row, batch-row count, explain verdict and doctor rollup, kept
through a later span of other keys and cleared by a later event for its key; a keyed drop kept
through a `no-change` tick, an observe failure, a retained-only span and a span of other keys; a
same-key event of another monitor or workspace that does not clear it; a later sibling of the
same key that does; an unkeyed drop kept through quiet ticks and a span that drops again and
cleared by a span that materializes and drops nothing; a rollup drop kept through the next hold
and cleared by the flush that materializes its key; a drop kept across reopening the store; a
drop of a removed, unparseable, duplicated or invalid definition reported in doctor; a drop kept
outstanding across a later observe failure and accumulated with a later drop; a span whose only
observation is dropped, kept through later quiet ticks; bounded, control-free identity text with
no payload; explain and doctor failing for both a retained and a dropped failure; a suffix that exactly fills the outbox and one record over
(a span is only admitted into an empty outbox, §2.7); a BigInt payload; a non-serializable later sibling; rollup window flushes that overflow,
fit, or roll back; and watch batches over capacity or with a BigInt payload. Each asserts the
three-outcome invariant and that the next tick or batch makes progress.

Suffix retry admission applies only while the owning SQLite transaction is still active after
an envelope failure. A savepoint-local `RAISE(ABORT)` may retain an earlier successful prefix
and queue the suffix. A transaction-wide `RAISE(ROLLBACK)` instead aborts the entire span:
the runtime **MUST** rethrow the original materialization error before any fallback retry or
checkpoint write. It must not start a replacement transaction to retain only the suffix after
the prefix has disappeared. Prior committed events/projections and the recipient cache survive;
the prior source checkpoint and held notify envelopes remain available for complete replay.
The native liveness predicate belongs to the same private SQLite connection as the registered
package-private transaction runner; it is not a source/plugin hook or a public transaction mode.
Verified by the real SQLite rollback/ABORT, nonempty committed-cache and forced-due reopen cases
in `poll-admission.test.ts`, and for a held not-due rollup flush (including an envelope captured
before a parsed source edit) in `rollup-admission.test.ts`.

The complete finite span **MUST** be committed before the first Interpret invocation: all successful
events, every recipient projection/cursor seed, sequential object snapshots (including empty text),
ordered retry suffix, and source/notify checkpoint are visible from an independent connection while
that first invocation is suspended. Held notify observations also belong to admission, even when
no event is emitted. An outer failure preserves prior source and notify state, all prior committed
rows, and the store's last-committed recipient cache; restart can retry from that prior state.

Admission **MUST** read current source/notify state and decide notify dispatch under the same immediate
transaction as its writes. A normalized serialized source-baseline token is captured before invoking
external observation code, so mutating the context object cannot change the expected baseline.
If the persisted source token changed before admission, the batch is refused without overwriting
the winner's checkpoint or held work, including an empty batch that omits `nextState`. Notify-only
updates committed before admission participate in the fresh dispatch decision. This guards changed
baselines; it does not provide cross-process leader election or distinguish an ABA return to the
same serialized source state. Not-due rollup checks also read and decide under their admission
write lock (§4.4), but acquire no source observations and preserve the fresh source checkpoint/time.

Transaction composition is package-private and accepts only implementation-owned synchronous work.
Both `runRuntimeTransaction` and `withStoreWriter` reject callbacks with `unknown` or `any` return
types and inferred return branches with a `then` member. The overload assignability check can
also reject an earlier overload that returns a promise, even when the final overload is synchronous.
Runtime checks reject returned thenables before commit when TypeScript hides the actual result.
This applies to an explicit `() => void` type argument, a callback already typed as `() => void`
or `() => object`, and an earlier promise or thenable overload that later synchronous signatures
hide. Examples include an earlier promise union or optional `then` member, and an earlier promise
overload alongside a later `never` signature. Effects scheduled through `queueMicrotask` or a
discarded promise fall outside the return type. The `@agentmonitors/core:check` target verifies the
callback types in `writer-callback.type-test.ts`, and `notify-policy-edit.test.ts` verifies runtime
rejection and rollback at both entry points.
The exported RuntimeStore API does not expose an executable transaction callback. This does not
claim that SQLite cancels asynchronous JavaScript effects. Watch batches use the same admission boundary under §2.4.

Verified: `libs/core/src/runtime/service.ts` — `AgentMonitorRuntime.tick()`, `ingest()`, and
`admitSpan()`, `flushHeldNotifyWork()` and `finishMaterializationSpan()`.

### 2.0 Source-config preflight (current)

A tick **MUST NOT** observe a monitor whose config fails its registered source's
schema. It **MUST** use the existing `validateWatchScope` helper, including its
friendly collection-strategy and timezone diagnostics, and report the joined
errors in `skippedMonitors` as `{ monitorId, validationError }` with no `nextDueAt`.
This check applies to directory-backed and persisted ephemeral monitors, before
due scheduling (even when not due), and before any held notify work can flush.
The monitor is absent from `evaluatedMonitors`; a rejected config is not an
attempted observation and creates no observation-history row.

**Existing invalid configs that previously ran now stop observing. This is
intentional.** Fix the reported config to resume. A skipped monitor's persisted
baseline, last-observation time, and pending notify state **MUST** remain intact,
including across restart; fixing only the source config resumes normal scheduling
and releases held work according to its existing notify policy. For example,
`value: 42` against a source requiring a string causes no source effect and leaves
an overdue debounce batch untouched; changing it to `value: fixed` allows the next
due tick to observe using the retained baseline and flush the captured batch.
Healthy sibling monitors **MUST** continue progressing.

Validation **MUST NOT** mutate the plugin's JSON Schema. The shared helper uses a
private copy because validator setup may annotate schema nodes. Frozen valid schemas remain valid and
must not prevent observation or watcher startup. A schema setup/evaluation exception
(such as a malformed regular expression) **MUST** fail closed for that monitor with
`Source schema validation failed: <cause>` through the existing joined validation
diagnostics: tick `skippedMonitors`, watcher startup `onError`/stderr, and definition
validation in explain/doctor/validate. It must not execute the affected source,
consume its baseline/cursor/held notify work, or abort healthy siblings, final
suppression cleanup, or hook-state refresh. Correcting the schema permits normal
preflight and recovery; ordinary scope rejections retain their existing messages.

Verify-artifact ownership reconciliation (§2.8) runs before observation preflight and does not
depend on the monitor's source config or cadence: an owner reaped while its monitor's config is
rejected supplies the same durable cleanup authority as any other inactive owner, and no lifetime is
derived from the rejected config. Ordinary source preflight still rejects that config before
observation, leaving baseline and legitimate notify work intact.

Continuous `watchMonitors()` startup **MUST** apply the same preflight before
calling `watch()` or reserving a watcher slot. Invalid monitors are excluded from
the returned handle and reported through `onError` (or stderr when no callback is
provided), with the same joined diagnostic. A rejected edit prevents further source
acquisition. An already requested batch may finish under its admitted policy. When the
rejected scope has held work, its admission closes until valid recovery (§4.6).

`monitor explain` **MUST** report a definition failure and `doctor` **MUST** report
an invalid monitor with the same diagnostic as `validate`. A rejected monitor's outstanding
dropped observation stays reported beside it, in explain's materialization stage and on doctor's
rollup (§2, "Admission outcomes when the outbox cannot retain a suffix"). Doctor **MUST NOT**
schedule a rejected scope: for example, `file-fingerprint` with valid `globs` and
`interval: bad` returns the authoritative validation error, `due: false`, and no
`nextDueAt`, while healthy siblings remain in the report. Diagnostic reads **MUST**
preserve source state, pending notify work, events, and observation history.
`daemon once` text and
JSON output and the continuous daemon log **MUST** expose validation skips even
when no events emit, naming the monitor and diagnostic; waiting for a next-due time
cannot fix invalid config. Runtime and built-CLI regressions in
`source-validation.test.ts` and `runtime-source-validation.test.ts` enforce these
boundaries with source side effects, sibling progress, and restart recovery.

### 2.1 Due scheduling

An interval monitor is due when its effective interval has elapsed since its last acquisition
attempt. The runtime **MUST** use the monitor's configured cadence when present, including legacy
settings (001 §3.1). Otherwise it uses the source's `defaultPollMs` when the value is finite and
positive, rounded up to whole milliseconds. For example, a plugin default of `1500.5` becomes
`1501` milliseconds for both the next acquisition and its reported deadline. The bundled source
defaults are:

| Source             | Default interval |
| ------------------ | ---------------- |
| `file-fingerprint` | 30 seconds       |
| `api-poll`         | 5 minutes        |
| `command-poll`     | 30 seconds       |
| `incoming-changes` | 30 seconds       |
| `schedule`         | 5 minutes        |

The runtime uses five minutes for any source that omits `defaultPollMs` or declares an invalid
value. The public `resolveMonitorCadence(frontmatter)` helper resolves authored settings and the
five-minute fallback. The runtime and `verify` use `resolveMonitorCadenceForSource` to also resolve
the plugin's default.

Monitors are scheduled independently by workspace, monitor id, and source scope. A target edit
can start on its own cadence immediately. Returning to a previous target preserves that target's
acquisition clock. `apps/cli/src/source-cadence.test.ts` checks default and authored intervals for
each bundled source, HTTP requests from an older API source registered under different names, and
rejection of a bare schedule. `libs/core/src/runtime/monitor-cadence.test.ts` covers invalid and
fractional defaults in acquisition and explain output. `apps/cli/src/source-cadence.type-test.ts`
checks that consumers can pass `resolveMonitorCadence` directly to `Array.map`.

The daemon checks for due monitors once per poll interval (`daemon run --poll-ms`, default 30
seconds), so a pull monitor's effective cadence is its interval rounded up to a whole number of
polls: `ceil(interval / poll) * poll`. A 45-second interval under a 30-second poll runs every 60
seconds. The daemon does not shorten its tick for a monitor. Instead, whenever the effective cadence
is longer than the interval, it **MUST** report it: in its start output, with one restart command
polling at the shortest such interval, and in the doctor report it serves, where `nextDueAt` is the
last acquisition plus the effective cadence. Sources with `watch()` pace their own
pulls (§2.3) and are not limited. Covered by `monitor-cadence.test.ts` and
`apps/cli/src/commands/daemon-lifecycle.integration.test.ts`.

#### Independent evaluation (_current_)

A monitor that waits on its source **MUST NOT** hold up the others (issue #884):

- One tick evaluates up to eight monitors at the same time, and starts the next as each one ends. The
  limit bounds the commands and requests that a tick starts together. `evaluatedMonitors` and the other
  result lists keep definition order, whichever source answers first.
- Each evaluation reads the clock when it starts, so a monitor that waited for a slot is not checked
  against an old time.
- Events are exposed to sessions when their own monitor's evaluation ends, not when the tick ends.
- Ticks can overlap (§10.2). A later tick **MUST NOT** call a source whose previous call in the same
  process has not returned. It still checks that monitor's held work: a debounce deadline or rollup
  window that comes due during the call is flushed on time (§2.6). The exception is a rollup window in
  the minute the call began: the call's own result decides that window, so it is part of the
  delivery (§4.4). A result that returns after a later minute fired does not reopen that minute. A forced tick (§10.1) does not
  release a debounce batch early while the call is open.

For example, two commands hang until their 30-second timeout beside a `* * * * *` monitor. The cron
monitor runs in every minute. If eight or more monitors hang at once, a monitor behind them waits for a
free slot or for the next tick, and can miss a cron minute or rollup window that closes first. Verified by `runtime/independent-admission.test.ts`.

#### Clock steps back (_current_)

Stored instants use the system clock, which can step back: a time server corrects a fast clock, or a
machine that keeps local time in its hardware clock changes system. A stored instant more than one
second ahead of the current time shows such a step, and it **MUST NOT** delay work for the size of the
step. The one-second allowance covers legacy instants stored in whole seconds. After a step:

| Stored instant                                    | Rule                                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Interval attempt, failed or successful            | An attempt in the future is due now. The new attempt starts a full interval.                            |
| Cron attempt (§2.2)                               | An attempt more than one minute ahead no longer blocks a matching minute.                               |
| Debounce `dueAt` (§4.3), `suppressedUntil` (§4.2) | Capped at the current time plus the policy's window on the next check, and stored, so it does not move. |
| Rollup window (§4.4)                              | Compares only with the last fired minute, so the next matching minute fires.                            |
| Retained-work retry (§2.7)                        | A deadline further ahead than its own backoff allows is due now. The attempt sets a new one.            |
| Event order (§1.1.7)                              | An observation takes the time of its object's latest earlier one, so the newest state stays last.       |
| High-urgency claim settle (§9.1)                  | An event acquired in the future is settled.                                                             |

For example, a 30-second monitor polls at 09:00 and the clock then steps back to 02:00. It polls at the
next check and every 30 seconds after that. A batch with a 15-second settle, held at 09:00, is stored
at the first check at or after 02:00:15. A step that leaves the last attempt in the past cannot be
detected; the next poll is then late by at most the step, which is shorter than the interval.
`runtime/clock-step-back.test.ts` checks each row, including a restart after the step and that an
ordinary long interval is not shortened.

A notify deadline is capped only when an observation recorded with it is itself in the future. A
deadline that is merely longer than the current policy's window is kept: it can belong to a guard saved
under an earlier policy whose identity was not recorded (§4.6).
`runtime/notify-legacy-policy-identity.test.ts` checks this. Retry backoffs are fixed values, not
authored policy, so a retry deadline is compared with its own backoff.

### 2.2 Cron scheduling

On each scheduling check a cron monitor can acquire in the current matching minute. The runtime
allows at most one acquisition per absolute minute, including through restarts and clock corrections
of up to a minute. After a larger step back (§2.1) only the last acquired minute is known, so an earlier
minute that comes round again can acquire again.
Adjacent matching minutes are eligible even when less than 60 seconds apart. A check after a
window closes does not backfill it.

SQLite serializes source starts. Under the writer the runtime checks the current owner, gate, and
durable cadence clock, then arms the reservation. After committing the reservation the runtime
reads the definition again. The daemon uses the isolated reader ([008 §3.4](./008-reliability-process-hygiene.md)).
An unchanged rescan preserves an in-flight owner. A definition edit during arming refuses a new
poll or watcher factory, even if the earlier scan still owns the gate. An established pull watcher
keeps its execution snapshot. The reread **MUST** match the published source scope, effective
cadence, effective notify policy, and urgency band before the runtime requests another pull. The
first pull requires the full definition to match. If the runtime refuses either pull because of an
edit within the same source scope, the watcher **MUST** release the reservation and wait for
publication, cancellation, or an elapsed-time recheck. The delay starts at 250 ms, doubles after
each refusal up to 30 seconds, and resets when a pull resumes. Each recheck follows the same
cadence and admission rules. Reverting an edit lets the watcher resume without another tick.
For example, an edit from immediate delivery to yearly rollup holds the next pull until the policy
is published or the edit is reverted.
`runtime/notify-boundaries.test.ts` verifies bounded rereads and writes during an unreconciled
rollup edit, admission under the published rollup policy, and recovery from a reverted cadence
edit. `runtime/monitor-cadence.test.ts` verifies startup after a reverted body edit.
Each yielded batch still checks the current admission gate before making durable writes (§2.4).

After the final read, the runtime checks the reservation, gate, definition contents, and cron
minute before calling the source. A refusal releases the reservation and restores the previous
clock. If arming or revalidation crosses the cron minute, a valid pull watcher stays active and
waits for its next eligible pull. Adjacent matching minutes can retry immediately.
An armed reservation excludes competing starts while its process can resume. A started attempt
records its clock at millisecond precision. If a process dies while a reservation is armed, the
next eligible check starts a fresh cooldown because the previous process may have called the source.

**Which process armed it (_current_).** A PID can be used again: a daemon in a container often has the
same PID on every start, and a reboot assigns PIDs anew. The reservation therefore records its
process's start identity ([008 §5.3](./008-reliability-process-hygiene.md)) with the PID. The check
treats a reservation as dead when:

- it names the checking process's own PID, but that process did not make it, or could not write its
  outcome;
- no process has the recorded PID, or the process with that PID has a different start identity.

A reservation written by an older version has no start identity, and some platforms cannot read one.
Such a reservation under another live PID is trusted for ten minutes from when it was armed, then
treated as dead. A start is normally armed for milliseconds, and a process that resumes later finds its
reservation gone and does not call the source. For example, a daemon that runs as PID 1 is killed while
it arms a poll. The new daemon, also PID 1, starts a fresh cooldown at the next due check and then
polls as usual. Verified by `runtime/armed-reservation-recovery.test.ts`.

A failed request or rejected result consumes its attempt. The successful observation timestamp,
source checkpoint, and notify state advance through their usual admission path. An older store can
use its last successful observation as the initial route clock until the first target acquisition
is recorded. For a legacy timestamp stored at second precision, the runtime uses the last
millisecond of that second for the first cooldown. A zero interval remains immediately eligible.
An interval deadline can be shown as `nextDueAt`. A cron monitor outside its window
is reported as waiting for a matching minute.

### 2.3 Continuous watchers

`AgentMonitorRuntime.watchMonitors(monitorsDir, workspacePath)` scans and validates the tree.
For each monitor whose source implements `watch()`, it reserves a watcher and consumes finite
batches. A source that declares `watchMode: 'pull'` gets runtime-paced iterator pulls. Factory
creation and the first pull share one acquisition, and each later pull needs its own acquisition.
Pull-driven sources perform target reads in response to pulls. Sources that omit `watchMode` or
declare `watchMode: 'push'` manage their own subscriptions. The runtime consumes push batches as
they arrive. Both watcher modes must honor
cancellation, and each batch goes through the same notify, event, and session projection
pipeline as `observe()`. Sources without `watch()` use paced `observe()`.

An active watcher owns source execution for its monitor. The tick loop still reconciles held
work and flushes settled debounce and eligible rollup holds when their delivery deadlines arrive.
Removing a definition or admitting a new source scope aborts its old watcher and fences off late
batches. A watcher checks its live definition before pulling again. A tick reports a malformed
cadence as a validation skip and aborts the affected watcher. The edited target can use
`observe()` after retirement. Daemon startup creates watchers and shutdown aborts and awaits
them through the handle returned by `watchMonitors()`.

If `watchMonitors()` fails part-way, for example because `onError` throws, it **MUST** abort and await the
watchers it started before it rejects, because the caller gets no handle to stop them (_current_).
Watchers from an earlier successful call keep running under their own handle. Verified by
`runtime/watch-startup-failure.test.ts`.

A watcher releases its slot after admitted work settles on completion, failure, or abort.
A per-watcher identity prevents teardown from releasing a successor's slot. Once the watcher
exits, `observe()` can resume on the next eligible tick, and a later `watchMonitors()` can start
a new watcher from its last durable checkpoint.

### 2.4 Watch-mode source-state checkpointing

> **Status: current.** Explicit finite watch batches replace the independent checkpoint callback.
> **Accepted decision, 2026-11-01:** the user selected “Explicit batches: change the watch contract
> so the runtime commits observations and checkpoint together (recommended).” An opaque checkpoint
> could previously advance before an observation was yielded; serialization alone did not prevent
> lost work after admission failure or a crash. Deferring it until the next yield is also insufficient
> when it covers several future yields. Association must therefore be explicit in the yielded value.

#### One finite batch and one commit

`ObservationSource.watch` returns `AsyncIterable<ObservationResult>`, reusing the poll result:

```typescript
yield {
  observations: [firstObservation, secondObservation],
  nextState: nextSourceBaseline,
};
```

Every yielded batch is one admission unit. The runtime **MUST** persist its source checkpoint,
notify state, successful event prefix (including all recipient projections/cursor seeds/snapshots),
and complete ordered retry suffix in one synchronous transaction. The whole unit **MUST** commit
before the first Interpret invocation or next iterator pull. No source/plugin callback, Interpret,
or other external asynchronous effect runs inside that transaction. A materialization failure with
successful durable retry admission is an admitted batch. So is one whose failed observation the
outbox could not retain and which was recorded `errored` in the same commit (§2). An
outbox/state/transaction storage failure is not.

`nextState` is source-owned change-detection/restart state, not a recipient baseline, delivery
receipt or agent acknowledgement. Omitted or `undefined` preserves the prior source baseline;
`null` resets it to the existing empty-state representation `{}`. The source **MUST** associate
only work covered by the finite batch, retaining replayability of unadmitted input. The runtime
can enforce the atomic association supplied by the source; it cannot infer omitted upstream events
or validate source-specific cursor meaning.

An empty `observations` array is valid for a state-only source batch. It introduces no source event;
normal notify evaluation may still flush already-held work. Source checkpoint and any resulting
notify changes share the same transaction, including when nothing emits. Like polling, the batch
updates `lastObservationAt` and records its normal no-change/rebaseline audit outcome; it is not
the former callback's state-only write that left observation timing untouched. An empty-batch state-write
failure is an admission failure, not a warning-only checkpoint operation.

#### Failed admission and lifecycle

Whole-admission failure **MUST** preserve the prior source/notify state and all prior committed rows,
record/report the error best-effort, close the iterator, and stop before requesting newer input.
A restart or one-shot fallback receives the prior baseline and can replay the unadmitted batch.
Durable retry obligations remain distinct from completed materialization. A watcher drains them
before its next pull (§2.7); the final owned-process crash proof remains separate runtime
recovery work.

Aborted or superseded watchers **MUST NOT** admit late batches. After an abort during Interpret,
already committed work survives and no newer iterator pull occurs. Iterator completion, setup
failure, admission failure and abort release only that watcher's own ownership token. `stop()`
awaits watcher completion; source implementations must release resources on iterator close or abort.
All state writes use the watcher's exact `(monitorId, workspacePath)` scope.

Ownership tokens fence watchers inside one runtime instance. Each watch also retains the serialized
source baseline captured before producer invocation, advances that expected token only after its own
successful batch admission, and refuses a later batch if the persisted baseline changed. Notify
state is read and dispatched under the admission lock. These checks prevent stale overwrite but do
not establish cross-process source leadership, distinguish source-state ABA, or promise exactly-once
acquisition by competing producers.

#### Breaking plugin migration

`ObservationContext.checkpoint` is removed. There is no independent checkpoint callback and no
bare-observation compatibility fallback. Migrate `yield observation` plus a separate checkpoint to
`yield { observations: [observation], nextState }`; collect all observations covered by one checkpoint
in the same finite array. A baseline-only update uses `{ observations: [], nextState }`. Runtime
validation rejects a legacy bare observation before changing state and stops that iterator with a
migration error. Poll `observe()` signatures remain unchanged; no bundled source currently uses
`watch()`.

A crash before admission leaves the old replay baseline. After admission, every accepted observation
is an event, durable retry, held notify work or intentional policy suppression. Sources that omit or
lag checkpoints may replay duplicates; this is not exactly-once source acquisition or agent delivery.
Verified by `watch-batch-admission.test.ts` (whole batch/suffix before suspended Interpret, independent
read visibility, rollback/reopen, state-only failure, missing/undefined/null state semantics, legacy
refusal, workspace isolation, abort, replacement ownership and lifecycle cleanup), with existing
end-to-end watch/poll exclusivity scenarios retained in `service.test.ts`.

#### Notify admission gate and teardown

While the notify admission gate ([§4.6](#46-effective-notify-policy-edits-current)) is closed — a
failed edit drain, an unresolved source, a rejected scope with held work, or retained work that
watcher startup could not drain (§2.7) — a yielded batch waits
on the consumer's stack and the iterator is not pulled again. The waiting batch is not admitted, so
it records no drop and queues no retry; its observations and `nextState` stay unpersisted until the
gate opens. Admission rereads the gate, cancellation and the watcher's ownership token in the same
synchronous turn as the batch's transaction. The watcher's source factory is likewise created only
once the gate is open, from the latest admitted definition and the baseline persisted at that turn.

`stop()`/abort releases a waiting batch unadmitted. A superseded watcher's batch is never admitted,
and that watcher releases only its own cache lease, never its successor's slot. Because one batch is
admitted at a time, completion or an iterator error happens only after the last admitted batch has
settled; only then does the watcher retire its slot and lease, so polling or a replacement watcher
reads the resulting durable baseline rather than overtaking it.

**Example.** A batch carrying cursor 111 waits while an edited-policy drain is blocked. A recovery
tick commits the old hold, then the batch is admitted with cursor 111; only after that may polling or
a later batch advance the baseline to 999. Reopening SQLite shows 999, never a stale 111.

`runtime/notify-checkpoint-teardown.test.ts` and `runtime/notify-boundaries.test.ts` verify waiting
batches at a closed gate, completion and error after admission, abort, token supersession, polling
and replacement exclusion, workspace/monitor isolation and independent SQLite reopen.

### 2.5 Tick result

`tick()` returns a `RuntimeTickResult` summarizing the tick:

- `evaluatedMonitors` — the ids of every monitor whose `observe()` or retained-work drain (§2.7) was attempted this tick (including monitors whose outcome was `errored`). A monitor that drains and then observes appears once.
- `emittedEventIds` — the ids of the durable events materialized this tick.
- `erroredObservations` — one `{ monitorId, message }` entry per monitor whose observation failed this tick (its `observe()` threw/rejected, or its `ingest()` failed), one when a held-work flush rolled back or left failed materializations (§2.6, §4.4), one per result whose source set `failure` ([003 §2](./003-source-plugins.md)), one per observation a debounce/rollup hold refused because it cannot be serialized (§4.7), and one per monitor whose retained work failed a drain attempt or is paused behind a terminal retry (§2.7). Each entry is pushed from the **same** code path that writes the `errored` row to `observation_history` (§15 `observation_history`), so the result is the single source of truth for tick-time failures — it is never recomputed by re-scanning history. A monitor that genuinely observed no change does **not** appear here.
- `skippedMonitors` — `{ monitorId, validationError }` for every monitor that cannot run as written:
  a monitor file the scan rejected (unreadable, over the size limit, YAML that does not parse, or
  any schema error), an unknown source (`unknown source "<name>"`) or invalid source config (§2.0);
  `{ monitorId, nextDueAt }` for an interval monitor or a retained retry waiting for its due time
  (§2.7), or `{ monitorId, waitingForCron: true }` while waiting for an eligible cron minute.
  An active watcher owns its cadence and can still have its definition rejected by a scan.

The runtime **MUST** surface `erroredObservations` so a caller (e.g. the CLI tick output, §10.1/§10.2) can report a failed observation rather than print a clean `emitted 0` that an author cannot distinguish from a genuine no-change.

A monitor that cannot run as written **MUST NOT** stop the other monitors: the tick evaluates every
valid monitor and reports the rest, on every tick until the file is corrected. An unknown-source
monitor that holds accepted notify work keeps it and is also listed in `erroredObservations`.
When a rejected file's id is also claimed by another monitor file (`foo.md` beside
`foo/MONITOR.md`), the rejected file's `monitorId` is its path relative to the monitors directory.
Watcher startup skips an unknown source the same way, reporting it through `onError`. Duplicate
monitor ids still fail the whole tick, because runtime state is keyed by id. Verified by
`apps/cli/src/commands/cli.integration.test.ts` ("monitors the tick cannot run").

The runtime **MUST** surface `skippedMonitors` so a caller can distinguish "monitors exist but are not yet due" from "no monitors found" — two situations that previously produced identical CLI output (issue #152).

Verified: `libs/core/src/runtime/types.ts` — `RuntimeTickResult`, `ErroredObservation`, `SkippedMonitor`; `libs/core/src/runtime/service.ts` — `tick()` populates `erroredObservations` in both the `observe()` and `ingest()` error branches alongside the `recordObservationHistory({ result: 'errored' })` write; populates `skippedMonitors` in the `!schedule.due` branch from the same scheduling decision.

### 2.6 Held notify work while the source fails (_current_)

Notify timing belongs to the runtime, not the source (§1.1.3), so a failing source **MUST NOT**
stop work that a hold already accepted. When a due monitor's `observe()` throws or rejects, the
runtime records the failure and then, if the monitor holds debounce or rollup work, runs the
same notify dispatch a successful tick with no new observations would run (§4.3, §4.4). A held
debounce batch whose `dueAt` has passed flushes, and a rollup batch flushes when its `window`
matches. The flush needs no new observation and no successful source recovery.

- **Same admission path.** The flush reads the held batch, window marker, source checkpoint and
  `lastObservationAt` under its admission write lock, and commits the flushed span (events,
  retained retries or `errored` rows, §2) together with the notify state that clears the hold,
  in one transaction. It is the same flush as a not-due tick's delivery deadline check
  (`flushHeldNotifyWork()`), and it is admitted while the failed poll still owns admission.
- **The acquisition remains recorded.** The flush preserves the source baseline and
  `lastObservationAt`. The next acquisition still waits for cadence (§2.1–2.2).
  Flushed events keep their captured content, effective urgency and observation time.
- **The failure stays visible.** The tick result lists the source failure in
  `erroredObservations` beside the flushed ids in `emittedEventIds`. The flush writes its
  `triggered` row (`observed: 0`) and the source failure's `errored` row is written after it, so
  the newest history row, and `monitor explain`'s observation stage (§10.7), still report the
  failing source. A process that dies after the flush commits but before that `errored` row is
  written leaves the flush and its acquisition durable. A later eligible acquisition can record
  a new outcome.
- **A failed flush keeps the work.** If the flush transaction rolls back (for example, its state
  write fails), the whole batch stays held. The failure is reported on the tick result and as a
  best-effort `errored` row, and the next tick tries again. Other monitors, and the same monitor
  id in another workspace, are unaffected.
- **Untrusted definitions still block.** The flush runs only while the monitor's admission gate
  is open. A schema-invalid definition is skipped before observation (§2.0), a missing one is
  never evaluated, and a definition rejected while `observe()` is in flight closes the gate
  (§4.6); in each case held work stays held.
- **Retained work comes first.** Held work, including this flush, **MUST** wait behind a
  pending, backing-off, failing or terminal retry: ordering takes precedence over the flush's
  timeliness. Both the delivery deadline check and `observe()` run after retained
  materialization work has drained (§2.7). While a retry
  remains, the monitor does nothing else that tick: its source is not called, so no source
  failure occurs and held work stays held behind the retry, which the tick reports instead
  (§2.7). A hold beside retained work is always newer than it, so flushing the hold first would
  reorder events. A terminal retry therefore keeps its monitor's held work held until the retry
  is re-armed.

The same applies while the source has not answered: a later tick flushes held work that comes due during
an open `observe()` call (§2.1). When that call returns, its observations are newer than the flushed
batch and start a new hold.

Not covered: continuous watchers (§2.3) do not run a tick-time `observe()`, and the cadence of
retrying a failing source is unchanged.

Verified: `libs/core/src/runtime/service.ts` — the `observe()` catch in the tick loop,
`flushHeldWorkDespiteSourceFailure()`, `flushHeldNotifyWork()` and `reportHeldNotifyFlush()`.
Proven by `libs/core/src/runtime/held-work-source-errors.test.ts` and
`libs/core/src/runtime/source-error-state.test.ts` (Refs #558). The order against retained work
is proven by `libs/core/src/runtime/retry-drain.test.ts`.

### 2.7 Retained work drains before newer source input (current)

Work the runtime has accepted but not yet materialized — the retry outbox's rows for one
workspace/monitor (§2, [retained observations](#retained-observations)) — **MUST**
complete before that monitor accepts anything newer. On every tick, after the source-config
preflight (§2.0) and before notify-edit reconciliation (§4.6), a deferred poll result, a not-due
rollup window flush (§4.4), the due check or `observe()`, the runtime drains the monitor's outbox:

1. It takes the oldest row in admission order: the materialization-order position the row
   reserved when it was queued (§2). Rows queued before positions were
   reserved come first, by enqueue time. Whole-second timestamps never decide the order.
2. A `pending` row whose next attempt is due is materialized from its stored envelope, exactly as
   its span would have materialized it, and completed atomically with removal of the row
   (`attemptMaterializationRetry`). Interpret runs after that commit. The drain then continues
   with the next row.
3. A failed attempt advances the row's persisted backoff and records an `errored` history row,
   and the drain stops: a younger row never completes ahead of an older one.
4. A `pending` row that is not yet due, or a `terminal` row, stops the drain without an attempt.

Malformed notify state **MUST NOT** prevent an otherwise eligible drain. For example, a due
retry still materializes from its stored envelope after reopening a database with an invalid
suppression timestamp on that monitor. Tick and watch startup then leave the malformed row
intact and refuse newer notify processing or source input for that route. Startup publishes
the committed retry in hook state even if the watcher cannot start.
Verified by `libs/core/src/runtime/retry-drain.test.ts`.

Before steps 2–4 apply to a row, a row whose observation is a verify artifact with cleanup
authority in effect (§2.8) is dropped rather than drained: it is removed from the outbox, whatever
its status, and the drain continues with the next row. A dropped row is never materialized, never
stops the drain and is not reported, so a retired artifact's retry, even a `terminal` one, never
pauses its monitor. Step 2's attempt re-checks that authority under its own writer lock; when
another writer recorded cleanup after the drain read the row, the attempt removes the row and saves
no event. If the removal itself cannot commit (a storage failure), the drain
stops as it does after a failed attempt: the row stays in place with its backoff unchanged, and the
next drain tries the removal again.

While any row remains, the monitor's source is not called, and nothing else that would put newer
work ahead of the retained work runs: no edit reconciliation, no deferred poll result, no rollup
window flush, and no debounce flush (a held debounce batch flushes only on a tick that reaches
`observe()`, including one whose source call fails, §2.6). A
hold that exists beside retained work is always newer than it, because a monitor with retained
work admits no span, so releasing the hold first would reorder events. Held work therefore
**MUST** wait behind a pending, failing or terminal retry; ordering takes precedence over the
timeliness of held work. That includes the held flush on a tick whose source call fails (§2.6),
which never runs ahead of retained work: the drain comes first, and a monitor with retained work
does not call its source that tick. A consequence is that a span is only ever admitted into an empty outbox for its monitor.

Each tick that leaves retained work in place reports it:

- a failed attempt, or a failed removal of a retired artifact's row: one `erroredObservations`
  entry with the error, beside its `errored` row;
- a `terminal` row: one `erroredObservations` entry and one `errored` row on every tick it keeps
  the monitor paused, naming the retry, both repairs (`agentmonitors monitor retry rearm
[--workspace <path>] -- <monitorId> <retryId>` and `agentmonitors monitor retry skip
[--workspace <path>] -- <monitorId> <retryId>`) and its last error. All flags precede `--` so a
  leading-hyphen monitor ID stays positional (005 §6). A terminal row is never attempted
  automatically; it stays until an operator re-arms or skips it, and the monitor stays paused
  until then;
- a row backing off: a `skippedMonitors` entry whose `nextDueAt` is the row's next attempt time.

Other monitors are unaffected: each monitor drains and pauses on its own outbox.

**Retired ephemeral monitors (current).** A cancelled or reaped ephemeral monitor
([007 §4.4](./007-agent-facing-interaction.md)) is never evaluated again, but its retained work was
accepted and **MUST** still be attempted. After evaluating monitors, each tick drains the outbox of
every retired ephemeral monitor that has rows in the ticked workspace, with steps 1–4, the same
attempt budget and backoff, and the same reports as above. The stored envelope is self-contained,
so no definition, source, source-config preflight or live session is needed, and the source is
never called. A retry completion, here or on a tick that evaluates the monitor, **MUST** project to
the declaring session if it has not ended ([§6.1](#61-session-identity)) or expired
([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)), whether it is active,
suspended or dormant, and even if the watch has since been cancelled. Once that session has ended or
expired the event is recorded but projected to nobody. It **MUST NOT** reach a sibling or later
session ([007 §4.6](./007-agent-facing-interaction.md)). A terminal row is reported (an `errored`
history row and a tick-result entry) once, not on every tick: again only after the monitor's newest
history row changes ([008 §8](./008-reliability-process-hygiene.md)). A
terminal row is re-armed or skipped like any other; a re-armed row is attempted on a later tick. A
suspended session's monitors are not retired, so their rows wait for a resume or for expiry to
retire them. Retirement itself writes nothing to the outbox, and the drain reads the retirement
from the durable declaration, so a restart between the two changes nothing. Verified by
`libs/core/src/runtime/retry-retired-ephemeral.test.ts`.

**History.** The retries a tick's drain completes are that tick's emissions, and the tick records
them in the monitor's one outcome row in `observation_history` (§15), never in a row of their own
beside it. (Held work a notify edit releases while it is reconciled, §4.6, keeps its own
`triggered` row, with `reason: 'notify-policy-edit'`.) When the tick goes on to admit a span (a poll result, or a held-work flush, including
one beside a failed source call), the span's batch row counts them: `emitted` is the drained
events plus the span's own, and the row is `triggered`. A tick whose only emissions are drained
retries, because the source returned nothing, the monitor was not yet due, or it took no newer
input this tick, records `triggered` `{ observed: 0, emitted: <drained count> }`. It never
records a `no-change` span row beside separate rows for the drained retries. `triggered` wins
over the source's own diagnostic, because events were emitted; when the source returned nothing
and reported `no-files-matched` or `rebaselined`, the row keeps it as `sourceOutcome`, so `monitor
explain` still diagnoses the source on that tick. When the tick also records an `errored` row for
the monitor (a failed attempt or discard after completed ones, a terminal retry, a failed source call, a failed held flush, a blocked notify edit, or an
ingest that throws), the drained count is recorded first, so the `errored` row stays the newest,
as it does for a span whose later sibling fails. A failed attempt with nothing completed before it
records only its `errored` row. `agentmonitors monitor history` therefore shows that a retried event was
eventually emitted without reading the event log. A continuous watcher's drain is not a tick and
writes no batch row; its events are on the event log.

**Operator repair.** A terminal row leaves its state only through one of two explicit repairs
(`AgentMonitorRuntime.rearmMaterializationRetry` / `skipMaterializationRetry`, exposed as
`agentmonitors monitor retry rearm|skip`, [005 §6](./005-cli-reference.md)). Each names the row by
its workspace, monitor id and record id; a row of another monitor or workspace is not found. Each
**MUST** refuse a row that is not terminal and change nothing: a `pending` row is still attempted
automatically, so resetting it would evade its attempt budget, and skipping it would give up work
the runtime can still complete.

| From                                | Repair | To                                                                                     |
| ----------------------------------- | ------ | -------------------------------------------------------------------------------------- |
| `terminal`                          | re-arm | `pending`, attempts 0, same last error, next attempt after the first retry delay (§15) |
| `terminal`                          | skip   | removed, with an outstanding loss recorded in the same transaction (§2)                |
| `terminal`, retired verify artifact | either | removed as verify-artifact cleanup, with no loss and no `errored` row (§2.8)           |
| `pending`                           | either | refused, unchanged                                                                     |

- **Re-arm** keeps the row's identity, envelope and admission position, so the drain takes it in
  its original place. Once it completes, the monitor resumes and takes newer input in order; if
  the attempt fails, the row backs off and can become terminal again as before. The attempt limit
  and backoff are unchanged.
- **Skip** records the row's observation as an outstanding loss and deletes the row in one
  immediate transaction, so neither happens without the other. The loss is reported and
  superseded like any other drop (§2). With the row gone, the drain continues with the next
  row, or, when the outbox is empty, the monitor takes newer input on its next tick.
- **A retired verify artifact's row.** When the row's observation is a verify artifact whose
  cleanup authority is in effect (§2.8), either repair removes it through the same discard the
  drain uses, with the same predicate, inside the repair's own immediate transaction, and records
  nothing: no loss, no `errored` row, no history row. Dropping it is the cleanup its owner asked
  for, not lost work, and a loss for its scratch key could never be superseded, since every later
  observation of that key is dropped too. Re-arm **MUST NOT** re-arm such a row. The decision is
  made under the repair's writer lock, never from an earlier read, so cleanup recorded by another
  writer after the caller read the row is honored. The repair succeeds, reports the outcome
  `verify-artifact-cleanup`, and wakes a paused watcher like any other repair; the monitor resumes
  as after a skip.

A watcher paused on a terminal row is woken by a repair made in its own process, instead of
waiting for its one-minute recheck. A repair made by another process (the CLI's in-process path
while no daemon runs) takes effect on the next tick or recheck. Both repairs survive a restart:
a re-armed row is an ordinary pending row, and a skip's loss row and removal are durable.

A continuous watcher drains its monitor's outbox before its first pull and after every admitted
batch, before pulling again. It waits for a backing-off row's next attempt, reports each failed
attempt through `onError` (with its `errored` row) and then waits for that row's persisted next
attempt, or for the first retry delay when the failure could not be recorded (so a row left due
is never re-attempted in a tight loop), and reports a terminal row once, then rechecks
it every minute, or at once after a repair in its process, until it is re-armed or skipped or the
watcher stops. A watched monitor is drained by ticks
as well, so an edit is not reconciled ahead of its retained work; each completion is one
synchronous transaction, so a tick and a watcher never complete the same row. Watcher startup
drains first too. When retained work remains at startup, the watcher's admission gate stays closed
(§2.4) and no edit is reconciled; a later tick that drains the work reconciles and opens the gate.

**Recipients.** A session registered after an observation was admitted **MUST NOT** receive that
observation, however late its retry completes. Registering a session reserves a position in the
same materialization order (`agent_sessions.registration_sequence`); a completed retry projects
only into sessions whose position is below its row's admission position. The comparison does
not depend on timestamps, so a session opened in the same second as the admission is still
ordered correctly. Resuming a session keeps its original position. For rows written before
positions were reserved: a retry without a position predates every positioned session, so no
positioned session receives it; a session without a position falls back to comparing its
whole-second registration time (`baseline_at`) with the observation time. An event materialized
in its admitting span needs no such check, because admission and projection share one
transaction. Held notify work released by a later flush is outside this rule: it projects into
the sessions that match when it is flushed.

**Restart.** Retained rows and their order are durable, so after a daemon restart the first tick
(or watcher startup) drains them before the monitor observes, in their original order. Each
completion deletes its row in the same transaction as its event, so each produces its event
exactly once.

Verified by `libs/core/src/runtime/retry-drain.test.ts`: a retry drained before newer poll input;
no source call while a retry fails or backs off; a retry that keeps failing, reported with an
`errored` row every tick through terminal while a sibling keeps emitting; retained work from
before a restart drained first in order, exactly once; a same-second session that never receives
the retry while an earlier one does; a retained watch batch drained before the next pull; a
restarted watcher kept closed until a tick drains its batch; held debounce work that stays held
behind a failing or terminal retry while the source rejects, then flushes after the retry
completes; and the fallbacks for rows and sessions without positions. The same file's
`history of a tick that drains retained work` cases cover the history rule: a drain-only tick as
one `triggered` row counting the drained events, drained events added to the span observed after
them, `no-change` when nothing drained or arrived, a failed attempt's lone `errored` row,
completed retries recorded before the failure that stops the drain, a drain on a tick where the
monitor is not due, the drained row ahead of the `errored` row of a source failure, a terminal
retry, a schedule error and an ingest that throws, and a `no-files-matched` or `rebaselined`
source outcome kept on the `triggered` row and diagnosed by `explainMonitor`. Its `history of a
tick that drains retained work, then resumes a retained poll result` case drains a retry a second
runtime on the same database queued, then admits a poll result held back by a blocked notify edit
(§4.6), and records one `triggered` row counting both. Its `held work
waits behind retained work while the source fails` cases count the drained retry in the held
flush row written beside a source failure, and record it ahead of a failed held flush and a
blocked notify edit. `verify-artifact-ownership-retry-drain.test.ts` records it ahead of a failed
discard.
`libs/core/src/runtime/atomic-ingest-retry.test.ts` (`retry Interpret after restart`) checks the
same single row after a restart, for each fault in the admission matrix.
`libs/core/src/storage/db.released-shapes.test.ts` opens every released `agent_sessions` shape.

### 2.8 Verify-artifact ownership (_current_)

`agentmonitors verify --use-workspace-daemon` (005 §16) proves a file-fingerprint monitor against
the user's persistent workspace daemon by creating a synthetic scratch file,
`<prefix>agentmonitors-verify-<token><suffix>`, whose 12-hex-digit `<token>` is the run's random
identity. A **verify scratch path** is one whose basename contains `agentmonitors-verify-<token>`;
the prefix and suffix are literal text from the monitor's glob, possibly empty (005 §16), and
`<token>` is the first 12 hex digits after the marker, since a suffix may itself start with one. The
runtime keeps the verified monitor's observations of that exact file out of every later lead session
once the run is finished with it, through **durable exact ownership** rather than a time-limited
suppression (sibling monitors are not covered; see "Guarantee and its limits" below).

**Registration (before the artifact exists).** Before creating the file, the run registers one
ownership record: `runId` (the token), the owner session (the run's own throwaway lead session),
`workspacePath`, `monitorId` (the monitor being verified) and the exact `objectKey` (the scratch
path). Registration **MUST** be refused when:

- the key is not a verify scratch path, or its token differs from `runId` (a real watched path can
  never acquire by-key authority; a verify that edits a real file keeps the exact-event-id cleanup of
  005 §16 step 9);
- the owner session does not exist, is not `active`, or belongs to another workspace;
- the same workspace, monitor and key are already owned by another run;
- the `runId` is already registered for a different owner, workspace, monitor or key.

Repeating an identical registration (a retry, including after a crash or daemon restart) is a no-op
that returns the existing record, so one run never holds more than one record. Only verify
registration creates these records.

**Proof phase.** While the owner session is `active` and has not requested cleanup, the artifact's
observations are ordinary work: they materialize and project normally, so the run can observe its
own proof delivery.

**Cleanup authority.** Authority takes effect when either:

- **`owner-request`** — the run asks for cleanup after its proof (`verifyArtifacts.requestCleanup`,
  §10); or
- **`owner-inactive`** — the owner session is closed, reaped as stale (§6.2), or missing.

Once recorded, it is never withdrawn; an owner that is inactive but not yet recorded supplies
authority only while it stays inactive, and reconciliation records it at the start of the next tick.
The first cause is recorded with its time (`cleanupRequestedAt`, `cleanupCause`); a later request or
reconciliation keeps the first record. `owner-inactive` is recorded when the runtime closes or reaps
the owner and again by reconciliation at the start of every tick, so a crash between ending the
session and recording the cause is repaired on the next tick. Until it is recorded, an inactive owner
supplies authority at every boundary below. When authority is recorded, the runtime
retracts every existing event for the exact key in that workspace and refreshes hook state, in
one store write.

**Filtering.** With authority in effect, the runtime drops observations whose object key equals the
registered key, for the registered monitor and workspace only, at three boundaries:

1. **Incoming observations** — after the CEL pre-filter and before notify dispatch (§4), inside the
   same transaction. A dropped observation never enters a debounce or rollup hold and never consumes
   a throttle window that a later legitimate change needs. Poll results and watcher batches pass
   through the same boundary.
2. **Held emission** — when held work materializes: debounce settle, rollup window and escalation
   flushes, the flush while the source fails (§2.6), the notify-policy edit drain (§4.6), and the
   retained-work drain (§2.7) on ticks and before watcher pulls. Legitimate items in the same held
   batch materialize unchanged. A flush whose only held items are dropped still clears the hold (a
   rollup window also commits its minute marker), so the dropped work is never retried; it
   materializes nothing and writes no `observation_history` row of its own, so on the
   failing-source path the source's `errored` row stays the newest. A retained retry row admitted
   before authority took effect is removed from the outbox in one immediate transaction that
   re-checks authority, before the drain's terminal and backoff checks. Its removal writes no
   event, no `errored` row and no history row: dropping it is the cleanup, not lost work. Retry
   completion re-checks authority in its own immediate transaction, so cleanup that another writer
   records after the drain read the row still drops it. A removal that cannot commit leaves the
   row in place and is reported as a failed drain step (§2.7). A hold
   refusal in the same dispatch (§4.7) is placed among the envelopes that survive this filter, not
   all dispatched ones (§2), so a dropped artifact never moves a refusal after a newer event of its
   key.
3. **Operator repair** — `monitor retry rearm|skip` (§2.7, "Operator repair") on a terminal retry
   row whose observation has authority in effect removes the row through the same discard, in the
   repair's own immediate transaction, recording no loss and never re-arming it.

Authority has **no wall-clock expiry**, and no successful poll, empty observation or other source
outcome retires it. Source plugins are unaware of ownership: their opaque state, baselines and
fingerprints are never cleared or rewritten, and the source contract (003) is unchanged. A source
that still remembers the deleted scratch file and reports its deletion after an arbitrary delay,
restart or config repair produces an observation that the incoming boundary drops.

**Exactness.** A matching basename alone confers nothing: an unregistered scratch-looking path, even
one projected into a reaped session whose host id looks like a verify session, is ordinary work. A
foreign workspace with the same monitor id and key keeps delivering, and sibling monitors whose
globs happen to match the scratch file are not filtered.

**Retention.** Records are retained without a TTL, one row per verify run, which also keeps a
retained key from ever being registered again. Nothing retires a record automatically; there is no
retirement command today, and accumulation across verify runs is accepted. The cost is dominated by
the workspace path and scratch key, each stored in the row and in the object index. Measured after
`VACUUM` with SQLite `dbstat` (4 KiB pages, 151-character workspace path, 188-character key,
samples of 100, 1,000 and 10,000 runs): about 850 bytes per run once cleanup is recorded, about
1,000 bytes while a record awaits cleanup (the partial index releases its entry on cleanup), or
roughly five runs per page.

**Guarantee and its limits.** For a run that registered its artifact, no observation of the exact
scratch key from the verified monitor reaches a lead session other than the owner once cleanup
authority is in effect, across arbitrary delay, daemon restart, held-work flushes, retained
materialization retries and config repair.
Sibling monitors whose globs happen to match the scratch file are not filtered, and their events
for it are neither dropped nor retracted. Before authority takes effect,
a run that was killed is still in its proof phase: its events stay visible until the daemon reaps
the owner as stale (§6.2) and retracts them. A client that predates ownership, or a current client
against a daemon that predates it, falls back to the legacy `events.suppressObject` tombstone with a
finite lifetime (005 §16 step 9), which does not carry this guarantee.

Verified: `libs/core/src/runtime/verify-artifact-ownership.test.ts` (real file-fingerprint
observations, SQLite close/reopen, an actual later-lead claim),
`libs/core/src/runtime/verify-artifact-ownership-retry-drain.test.ts` (retained retries dropped on
the tick and watcher drains, including a terminal one, a legitimate row behind a dropped one,
cleanup recorded by a second writer before completion commits, and a removal that cannot commit,
with exactness controls),
`libs/core/src/runtime/verify-artifact-ownership-refusal-position.test.ts` (a hold refusal behind a
dropped artifact keeps its place among the kept envelopes, with an unfiltered control),
`libs/core/src/runtime/retry-repair-retired-artifact.test.ts` (re-arm and skip of a terminal
retired-artifact row remove it with no loss, the monitor resumes and a paused watcher wakes, with
unregistered, foreign-workspace and proof-phase controls that still record the loss or re-arm) and
`libs/core/src/runtime/verify-artifact-rejected-config.test.ts`; schema in
`libs/core/src/storage/schema.ts` (`verify_artifacts`).

### 2.9 User-level monitors in a project (_target_)

> **Status: target** (Refs #194, #258). The authoring rules are in
> [001 §6.1](./001-monitor-definition.md#61-user-level-monitors-target).

Each enabled project's runtime evaluates the user monitors root beside the project's own. A
user-level monitor is then an ordinary monitor of that project, with a `user:` id.

- **State.** `monitor_state` is already unique per `(monitor_id, workspace_path)`
  ([§15](#15-persistence-schema-appendix)), so each project keeps its own baseline and notify state.
  No schema change is needed.
- **Events.** An event carries the workspace that observed it, even when the watched path is outside
  every project. It projects into that workspace's lead sessions only.
- **First run and return.** For a stateful source, the first successful evaluation in a project records
  a baseline and emits nothing. Other sources, such as `schedule`, and a failing `command-poll` behave as
  they do in a project monitor. A later evaluation compares against that project's stored baseline, so time without a daemon yields the net
  change.
- **Fault isolation.** A user-level monitor that cannot be parsed, names an unknown source or shares
  its id with another user-level monitor **MUST** be reported and skipped. It **MUST NOT** fail the
  tick or stop watchers for the project's monitors. Only the monitors sharing the id are skipped.
  Skipping keeps that id's state and held work, and aborts its watcher until the definition is valid.
  Faults among project monitors keep their current behavior.
- **Cost.** A path or endpoint outside any project is checked once per project with a running daemon.
  Sharing one check between projects is out of scope.

This holds with one daemon per workspace and with one per user
([§10.8](#108-one-daemon-per-user-target)), because workspaces keep separate databases by default in both. A shared
`AGENTMONITORS_DB` still separates them by workspace path.

**Required tests** ([004](./004-validation-testing.md)), against a real daemon:

- Two projects share one user-level monitor. A change in one reaches only its sessions, including
  after a daemon restart.
- A session returning to a project receives one event for the net change.
- A project without the watched file never fires.
- A broken user-level monitor is reported while project monitors keep delivering.
- The same name in both roots gives two monitors with separate state.
- A project that is not enabled starts no daemon, and disabling a project stops its user-level monitors
  on the next tick while its project monitors are unaffected.
- A user-level monitor that becomes invalid while holding a debounced change delivers it once repaired.

### 2.10 First baseline at session start (_current_)

A monitor's first observation records its **baseline**: what later observations are compared with.
A change made before that observation is part of the baseline and is never reported. A change made
after `session start` returns **MUST NOT** be lost this way, including when the same command booted
the daemon.

For Claude Code, after registering the session (and writing any recap), `session start` asks the
daemon which persistent monitors of its workspace still have no baseline (`baselines.pending`,
§10.5) and returns when none remain. The wait is bounded at **5 seconds**, in addition to any
daemon-start wait (§10.2), and never changes the command's stdout or exit status.

- A baseline is recorded once any usable result has been admitted for the monitor in this workspace,
  even one that returned no observations. A result that reports a failed run
  ([003 §2.9](./003-source-plugins.md#29-execution-reports-and-source-health-current)) is not usable,
  but a failure after a usable result keeps the earlier baseline. A baseline stored by an earlier daemon counts: it
  predates this session, so the command does not wait.
- A monitor without a baseline whose latest recorded attempt is `errored` is not waited for. Stderr names it and says
  that its first observation failed. A monitor whose source is not registered is never observed and
  is not named; validation reports it.
- When the bound is hit, stderr names the monitors whose baselines are still being taken. A daemon
  that does not answer within the bound is reported the same way, without names.
- Only a timed-out request is asked again. A daemon that is unreachable, or answers with an error,
  ends the wait at once, and stderr says which.
- A daemon that does not observe this workspace ends the wait, and stderr says so. Workspace paths
  are compared by filesystem identity, so a symlinked spelling matches.
- Every such notice says not to edit watched files yet.

The guarantee does **not** cover:

- a `cron` cadence, which observes only in a matching minute;
- a watch source that pushes batches (`watchMode` other than `pull`), which yields when it chooses;
- a monitor whose definition changed after its baseline was taken, where the source may
  re-baseline on its next observation;
- a monitor or ephemeral monitor added after the session started;
- a daemon that does not observe this workspace, or predates `baselines.pending`;
- Codex registration (`hook session-start --host codex`), whose host deadline cannot cover the wait.

Verified: `libs/core/src/runtime/service.ts` (`pendingBaselines`) and
`apps/cli/src/baseline-wait.ts`; proven by `libs/core/src/runtime/pending-baselines.test.ts` and
`apps/cli/src/commands/session-start-baseline.integration.test.ts`.

### 2.6 Source-neutral external event contract

> **Status: current envelope contract, store receipt operation and queries, target ingestion.**
> Core publishes admission and identity helpers, structured validation errors, and immutable
> limits. `RuntimeStore.withExternalEventReceipt()` accepts an envelope for receipt persistence
> (§2.6.1). The store also exposes receipt and sequence reads (§2.6.2). Runtime routing,
> CLI ingestion, and daemon ingestion remain target behavior.

`agentmonitors.external-event.v1` represents one producer-reconstructed current-state snapshot. Its
required top-level fields are `schema`, `monitorId`, `source`, `upstreamEventId`, `objectId`,
`objectSequence`, `eventKind`, `changeKind`, `occurredAt`, `resumeToken`, `scope`, and `state`;
unknown top-level fields are rejected. `changeKind` uses `created | modified | deleted | descoped`.
`objectSequence` is a non-negative safe integer. `occurredAt` accepts RFC3339's case-insensitive
`T`/`Z`, arbitrary non-empty fractional seconds, numeric offsets, and leap-second forms
at any UTC month end (including offset spellings). Validation checks syntax and calendar
placement, rather than consulting an announcement table. `scope` contains
only local query metadata; `state` is a JSON object containing current state, never instructions or
an incremental patch. The envelope cannot set monitor policy, instructions, urgency, shaping,
notify strategy, tags, workspace paths, or recipients.

Validation applies these UTF-8/canonical-JSON limits before any future mutation:

| Value                                                                          |                                                Limit |
| ------------------------------------------------------------------------------ | ---------------------------------------------------: |
| Canonical serialized envelope                                                  |                                              256 KiB |
| Identifier (`monitorId`, `source`, `upstreamEventId`, `objectId`, `eventKind`) |                                            512 bytes |
| `resumeToken`                                                                  |                                          2,048 bytes |
| Scope keys / canonical scope                                                   |                                          32 / 32 KiB |
| Scope key                                                                      |                                             64 bytes |
| Scope value                                                                    | String or at most 16 strings, each at most 512 bytes |
| State object/array nesting                                                     |                                            32 levels |

Scope keys `ingressSource`, `eventKind`, `changeKind`, `upstreamEventId`, `objectSequence`, and
`occurredAt` are reserved for runtime-owned query metadata. Empty identifiers/cursors, invalid or
non-finite JSON values, accessors/custom objects, cycles, sparse arrays, extra array properties, and
unsafe integers are rejected without invoking accessors or echoing state in the structured error.
Own `__proto__` keys anywhere in scope/state, including nested objects in arrays, are refused
at envelope admission so downstream copying cannot invoke the legacy prototype setter.
`constructor` and `prototype` remain ordinary data keys.

The `monitorId`, `source`, `upstreamEventId`, `objectId`, and `eventKind` strings MUST be
well-formed Unicode so SQLite text binding preserves their exact values. Admission refuses
lone UTF-16 surrogates in these fields with permanent `invalid_envelope` and a diagnostic that
omits producer content. An astral character such as U+1F680 and a literal U+FFFD are valid.
Within `scope` and `state`, lone surrogates retain their canonical JSON escapes (§16) and
distinct values retain distinct semantic hash inputs.

Canonical JSON recursively sorts object keys and preserves array order. The semantic SHA-256 hash
selects exactly `schema`, `monitorId`, `source`, `upstreamEventId`, `objectId`,
`objectSequence`, `eventKind`, `changeKind`, `occurredAt`, `scope`, and `state`, excluding
`resumeToken` and unknown properties, allowing one upstream event to replay from another relay cursor. The
snapshot object key is `external:` plus canonical JSON for `[source, objectId]`, avoiding delimiter
collisions. The receipt and object-sequence storage schema (§15), store receipt operation (§2.6.1),
and store reads (§2.6.2) are current. Observation mapping and ingestion remain target behavior in §16.1.

Verified: `libs/core/src/external-ingress/json.test.ts`, `contract.test.ts`, and
`contract-boundaries.test.ts`.

#### 2.6.1 Receipt operation (_current store operation, target ingestion_)

`RuntimeStore.withExternalEventReceipt(input, operation, acceptedAt?)` decides one event under an
immediate SQLite writer transaction. The store revalidates the envelope and captures the supplied
canonical workspace identity once before any lookup or write. Workspace and completion event IDs
MUST be nonempty, well-formed Unicode strings. SQLite stores the exact identity without Unicode
normalization. For example, `é` and `e` followed by U+0301 remain distinct workspace keys.

The store makes these decisions in order:

1. **Duplicate or conflict.** An existing receipt with the same `(workspace_identity, monitor_id,
source, upstream_event_id)` key and semantic hash returns `duplicate` and the stored receipt
   only when every retained envelope field matches the validated input. A mismatch is corrupt storage.
   A different hash returns `conflict` with the existing receipt ID. Both paths skip the callback
   and leave storage unchanged. Changing a relay cursor alone therefore replays the first receipt.
2. **Stale.** A new receipt with `objectSequence` at or below the object's mark returns `accepted`
   with outcome `stale`. The store records it for idempotency and leaves the mark and durable work
   unchanged.
3. **Accepted.** A new event above the mark, or the first event for an object, reserves the mark at
   its sequence before invoking `operation`. The callback produces the durable consequence and
   then the store writes the receipt. The mark, receipt, and callback writes commit together.

Before using a sequence mark, the store MUST verify that its referenced receipt belongs to the
same workspace, monitor, source, and object, and has the same upstream event ID and sequence. A
stale receipt cannot support a mark. The only mark that can lack a stored receipt is a matching
reservation made by an enclosing operation that is still in flight on the same connection. A mark
that fails these checks aborts acceptance before the callback or any write.

The callback MUST finish synchronously and perform its durable work through the same database
connection. It returns a `materialized` completion with unique event IDs and an optional
materialization time (defaulting to the acceptance time), or `held` or `suppressed` without event IDs
or a materialization time. `failed` remains reserved for exhausted deferred work. The store refuses
an async function before invocation and rolls back a returned promise or thenable. The guard refuses
later calls through the receipt's connection in the callback's own async context. A pre-existing
async scope runs outside that guard. The caller MUST keep all durable work synchronous on the
receipt's connection and ensure work handed to a pre-existing scope makes no deferred writes. The
caller MUST propagate a database error that aborts its SQLite transaction.

Re-entrant calls on the same connection use savepoints. The store refuses the exact receipt
identity while it is being accepted. Because the outer call reserves its sequence first, an outer
sequence of 2 makes a nested sequence of 1 or 2 stale. A nested sequence of 3 can commit and raises
the mark to 3, even after the outer call writes its receipt at sequence 2. An outer rollback also
rolls back the nested work. Any failed write or thrown callback rolls back the affected span,
including its projection cache changes. If SQLite aborts the whole transaction, further store
writes in the callback are refused. Independent writers serialize before checking keys and marks.

Receipts returned from this operation contain only durable identifiers, ordering, outcome, retry
metadata, timestamps, and event correlation. Producer state, scope, cursor, semantic hash, and
workspace identity are absent. A returned stored receipt MUST pass the envelope field and outcome
checks. Numeric values MUST use SQLite INTEGER storage and fit their declared ranges. Timestamp
validation occurs on raw epoch seconds before conversion to `Date`. A materialized receipt requires
event IDs and a materialization time with no scheduled retry. Other outcomes carry neither event
correlation nor materialization time. A stale receipt has no retry state, a suppressed receipt has
no scheduled retry, and a failed receipt requires an attempt and an error with no scheduled retry.

Verified by `libs/core/src/external-ingress/persistence.test.ts` and `public-contract.test.ts`
(004 §2.15).

#### 2.6.2 Receipt and sequence reads (_current store queries, target ingestion_)

Both queries are read-only and require nonempty, well-formed Unicode lookup strings. They match
the caller's exact scope without normalizing or substituting characters. For example, a workspace
key containing literal U+FFFD is a valid scope, and a key containing a lone surrogate is refused
before binding to SQLite.

- `RuntimeStore.externalEventReceiptStatus(workspaceIdentity, receiptId)` returns compact receipt
  metadata (§2.6.1) or `null` when the ID is absent from that exact workspace. The workspace is
  matched before the receipt is decoded, including when a receipt in another workspace is corrupt.
- `RuntimeStore.externalObjectSequence(workspaceIdentity, monitorId, source, objectId)` returns
  `workspaceIdentity`, `monitorId`, `source`, `objectId`, `highestSequence`, `receiptId`,
  `upstreamEventId`, and `updatedAt` for exactly that route. A missing route returns `null`.

Receipt decoding is shared with acceptance and replay. It validates stored envelope fields and
outcomes, checks raw SQLite integer types and ranges before conversion, and refuses unsafe retry
diagnostics. Receipt storage requires UTF-8 SQLite encoding. The shared decoder reads SQLite TEXT
as bytes and refuses malformed UTF-8 before field validation. Valid U+FFFD and U+FEFF are preserved.
Stored receipt and sequence primary IDs and the receipt ID in a mark MUST be ULIDs (§15).
Lookup arguments still follow the nonempty, well-formed Unicode rule above.

The sequence query uses the same mark validation as the writer (§2.6.1) and reads
the mark and its receipt in one SQLite snapshot. Inside the accepting connection's receipt
callback, a correctly matched reservation is visible while its receipt ID is still absent from
storage. Other connections see committed data. A corrupt matching row or an incoherent mark
throws an error without including stored values.

Verified by `libs/core/src/external-ingress/persistence-queries.test.ts` and
`public-contract.test.ts` (004 §2.15).

## 3. Persisted Monitor State

Each monitor has persisted runtime state containing: `lastObservationAt`, `sourceState`, `notifyState`. `sourceState` is owned by the source plugin and returned via `nextState`. `notifyState` is owned by the runtime and records delivery timing state such as active suppression windows for throttle, pending observation batches for debounce, and the accumulated rollup batch (`pendingRollup`, [§4.4](#44-scheduled-rollup-pace-mode-current)) held between delivery windows.

This split is important: source plugins own change-detection state, while the runtime owns notification timing behavior.

**Workspace scoping (issue #345 / #307):** this state is keyed by
`(monitorId, workspacePath)`, never `monitorId` alone. The global database can
hold the same monitor id in unrelated workspaces, so every runtime read/write of
monitor state names its workspace scope (the tick loop, `ingest()`,
the watch path, and `explain`/`doctor` all thread it
through). See the [`monitor_state` schema](#monitor_state) for the key, the
NULL-safe uniqueness, and the one-time re-baseline migration.

**Restart-safety / upgrade backfill (issue #109):** When a persisted `notifyState.pendingDebounce` or `notifyState.pendingRollup` batch is hydrated on daemon restart, envelopes written before the range-urgency upgrade may lack an `effectiveUrgency` field. The runtime **MUST** backfill it on hydration using `effectiveObservationUrgency(monitor, observation)` so that the materialized `monitor_events.urgency` row is never written with an undefined value. `effectiveObservationUrgency` degrades cleanly when the hydrated monitor snapshot itself lacks `urgencyMax` (old monitor): the `URGENCY_BY_RANK[NaN] ?? lo` fallback returns the monitor's base urgency. The `pendingRollup` batch survives daemon restarts and flushes on the next window opening (BP1; [§4.4](#44-scheduled-rollup-pace-mode-current)).

**Malformed notify state (_current_).** A state read **MUST** validate the persisted runtime-owned
fields, including the structure of held batches and each held observation's title and timestamp.
Invalid JSON, JSON `null`, and an invalid state
shape **MUST** produce a diagnostic naming the monitor and workspace and leave the row intact.
`doctor` **MUST** continue to report readable holds in the same workspace, including after reopening
the database. `monitor explain` reports malformed state as a notify-stage failure. For example, if
`broken` has a truncated JSON cell and `held` has a valid debounce batch, `doctor` reports the
diagnostic for `broken` alongside the accepted observations for `held`. Explain retains the
monitor's persisted observations, events, and projections. When the definition is missing or
rejected, this fallback retains only projections of events from the requested workspace or
workspace-agnostic events, for recipients in the requested workspace or global sessions. The
displayed event history limit applies only to events. Tick and watch startup isolate a malformed
read to its route even if the workspace scan saw readable state. The runtime continues
to treat plugin-owned `sourceState` as opaque JSON.

Verified by `libs/core/src/runtime/persisted-json-columns.test.ts` and
`libs/core/src/runtime/persisted-json-isolation.test.ts`.

Verified: `libs/core/src/runtime/types.ts` — `MonitorRuntimeState` (lines 131–135); `libs/core/src/storage/schema.ts` — `monitorState` table (lines 98–105).

### 3.1 Local data permission model — the local trust boundary (_current_)

Agent Monitors persists private snapshot, event, diff, and source-state data and serves an
**unauthenticated** IPC socket entirely on the local machine (NP1; the daemon holds no network
identity). The trust boundary is therefore the **current OS user**: no _other_ local user may read
persisted data, read hook state, or reach the daemon socket to inspect/claim/ack events or stop the
daemon. On multi-user hosts with permissive home/XDG directory modes this is not automatic, so the
runtime and CLI **MUST** establish owner-only modes at creation time **and MUST tighten pre-existing
artifacts on startup** (BP4, [000 §5](./000-principles.md)).

- **Directories — `0700` (`rwx------`):** the per-workspace data directory, session directories
  (which hold hook state), the socket directory the daemon creates, and the startup-lock directory.
- **Files — `0600` (`rw-------`):** the SQLite database, its `-wal`/`-shm`/`-journal` sidecars,
  hook-state files, the startup-lock pid file, the `.claude/agentmonitors.local.md` coordination
  file, and `daemon run --detach`'s `--log` file. (The `.claude` directory itself belongs to the
  host tool and is **not** re-moded — only the coordination file we own is.)
- **The `--detach` log's parent directory is Agent-Monitors-owned only conditionally.** A _missing_
  parent (default or a missing ancestor under a custom `--log`) is always created `0700` — the
  runtime is the one creating it, so there is no pre-existing mode to preserve. A pre-existing
  parent is only tightened when it is the **default** location (the workspace data directory); a
  pre-existing **custom** `--log` parent (e.g. a repo checkout or a shared logs directory the user
  chose) is left exactly as it is, mirroring the existing `--socket`-directory treatment above — the
  runtime does not own it and silently removing group/other access would be a functional regression,
  not a hardening.
- **The `--detach` log FILE is always owner-only and fail-closed against a symlinked path**,
  regardless of whether its parent is the default or a custom location: it is created `0600` if
  missing and tightened via `restrictExistingPathMode` if it already exists as a regular file, but
  when the path is a symlink, tightening intentionally no-ops (never touches the mode of the
  symlink or its target) — and the runtime does **not** then fall back to opening through the link.
  The final open uses `O_NOFOLLOW` (`ELOOP` if the last path component is a symlink) and `fchmod`s
  the resulting descriptor rather than the path, so a planted symlink at the log path is refused
  (surfaced as a clean spawn failure) instead of silently appending the daemon's output into
  whatever it points at.
- **The `--detach` log's `fchmod` is fail-closed, not warn-and-continue.** If that final `fchmod`
  on the opened descriptor itself fails — e.g. `EPERM`/`EACCES` because a pre-existing `--log` file
  is owned by another user and open-for-append succeeded but tightening did not — the runtime
  closes the descriptor and refuses to start the detached daemon, reporting an actionable error
  naming the path and the underlying cause. This is a deliberate exception to "degrade gracefully"
  below: that rule covers artifacts the runtime silently _tightens_ without changing whether the
  triggering operation proceeds (a socket, a directory, a hook-state file, the database — all of
  which need only to be written, not to gate anything). The log file is different: whether it can
  be made owner-only gates whether the daemon starts logging at all, and the log carries workspace
  paths and monitor-failure details for the lifetime of the process. Starting to write those details
  into a file the daemon cannot secure is worse than refusing to start; the caller can point `--log`
  at a file it owns, or remove the existing one, and retry.
- **Sockets:** the Unix domain socket is **bound under a restricted (`0o077`) umask so it is born
  `0600`** (Node binds a Unix socket synchronously inside `listen()`, so the umask window closes
  before the socket is observable), then re-chmod'd `0600` after bind as defense-in-depth, and —
  decisively — lives inside an owner-only directory, so other users cannot even traverse to it on
  platforms that ignore socket permission bits for `connect(2)`. Because `chmod` follows symlinks
  (there is no `fchmod` for a path that cannot be `open(2)`'d), the owner-only parent directory — not
  the post-bind chmod — is the load-bearing guard against a swapped-symlink race.
- **Creation invariant.** On-disk databases are opened under a restricted (`0o077`) process umask so
  the WAL/SHM files SQLite creates itself are private from birth; directories are created with an
  explicit `0700` mode (a permissive umask cannot re-add group/other bits to `0700`); files are
  written `0600`.
- **Migration — tighten on startup.** An artifact created by an earlier, pre-hardening version keeps
  its world-readable mode until re-moded. Each startup re-applies the owner-only mode to existing
  databases, sidecars, hook-state files, and Agent-Monitors-owned data/session/socket directories.
  This includes the Agent-Monitors-owned **default** socket directory even when the database is
  `:memory:` (which has no on-disk file to tighten at `createDb`) — a pre-existing world-readable
  default socket directory must not slip through. Re-application is idempotent and performed **once
  per process** (a process is one startup), so the steady-state write path — hook state per lead
  session per tick — does not re-`lstat`/`open`/`fchmod` an already-verified path. Tightening is
  **symlink-safe**: it `lstat`s first, refuses to act on a symlink, and re-opens with `O_NOFOLLOW`
  before `fchmod`, so a planted symlink cannot redirect a `chmod` onto a file the user does not own.
  A socket directory the user _explicitly chose_ (`--socket` / `AGENTMONITORS_SOCKET`) or a shared
  system directory is **not** tightened — only Agent-Monitors-owned directories are.
- **SQLite lock ownership.** Existing SQLite artifacts MUST be tightened before this
  process opens its first connection to that database. Newly created artifacts remain
  protected by the restricted umask. Permission migration MUST NOT open and close
  independent descriptors on artifacts owned by a live SQLite connection: on POSIX,
  closing those descriptors releases SQLite's locks. An artifact that is already `0600` is
  not opened, so a second copy of core loaded in the process, with its own empty cache, leaves
  the first copy's locks alone. The CLI also MUST NOT read monitored files in a process that
  holds the database open, because a glob can match the database: `daemon run` and `daemon once`
  both observe `file-fingerprint` in a child process ([008 §3.4](./008-reliability-process-hygiene.md)).
  Equivalent relative, absolute,
  and symlinked paths resolve to one actual database path for both SQLite and
  permission migration, including the target directory and sidecars. The canonical
  path shares the once-per-process permission cache; generic filesystem tightening
  still refuses symlinks. A dangling database file symlink is rejected before
  SQLite opens or creates its target because it has no stable canonical identity.
  Hard-link database aliases are unsupported. Outside an explicit
  transaction, a long-lived reader MUST observe each later committed process write;
  a competing process MUST read only committed data and receive `SQLITE_BUSY` when
  trying to write while an immediate transaction owns the writer lock. Regression:
  `db-visibility.test.ts` exercises independent processes without warming or reopening
  the original reader.
- **Degrade gracefully where the artifact is not ours.** Tightening never _fails_ an operation that
  only needs write access. When the target exists but is owned by another user (a caller pointed,
  say, `--hook-state-path` into a shared group-writable directory), the `chmod` returns
  `EPERM`/`EACCES`; the helpers emit **one structured stderr warning per path per process** and
  continue, leaving the mode unchanged — they do **not** throw. The daemon must never die because an
  artifact it was asked to write is not one it can chmod; correspondingly, a single malformed or
  unexpected IPC request is answered with an error response, never allowed to crash the daemon
  process ([§10.4](#104-ipc-wire-protocol)). This rule governs artifacts the daemon tightens
  incidentally to an already-necessary write; it does **not** cover the `--detach` log file's own
  `fchmod`, which is fail-closed per the bullet above — there the mode check gates whether the
  daemon starts at all, not merely whether a write that would happen regardless succeeds.
- **Windows.** POSIX modes are not meaningful; the helpers create the paths without mode enforcement.

Verified: `libs/core/src/security/local-permissions.ts` — `ensurePrivateDir`,
`restrictExistingPathMode`, `withRestrictedUmask`, `writePrivateFileAtomic`, `restrictSocketMode`;
`libs/core/src/storage/db.ts` — `createDb`;
`libs/core/src/runtime/service.ts` — hook-state writes; `apps/cli/src/daemon-ipc.ts` — socket,
startup lock, and the long-socket-path fallback ([§10.3](#103-socket-path-resolution));
`apps/cli/src/local-state.ts` — coordination file; `apps/cli/src/detached-spawn.ts` — `openLogFd`
(the `--detach` log: a missing parent always created `0700`, an existing parent tightened only at
the default location, and the log file itself created `0600`/tightened via
`restrictExistingPathMode` before every append, then opened `O_NOFOLLOW` with the descriptor
`fchmod`'d — never the path — so neither the ambient umask, a pre-existing permissive file/dir from
an earlier run, nor a symlink planted at the log path leaves it world-readable or writes through to
an unintended target; a descriptor `fchmod` failure closes the descriptor and fails the spawn rather
than warning and continuing); tests:
`local-permissions.test.ts`, `storage/db-permissions.test.ts`,
`daemon-ipc.test.ts`, `detached-spawn.test.ts`, `open-log-fd-fail-closed.test.ts`, and the
real-binary UAT in `apps/cli/src/commands/cli.integration.test.ts`.

### 3.2 Workspace database schema versions (_current_)

The `agentmonitors_migrations` table records one row per committed migration. Its single column is
`version INTEGER PRIMARY KEY CHECK (version > 0)`. Openers look up the name case-insensitively and
MUST refuse an incompatible schema at that name before applying any migration. A database without
the ledger name starts at version 0 regardless of its SQLite `user_version` header. Migration 1
preserves that header and applies the existing schema probes and rebuilds to establish the runtime
baseline. Subsequent schema changes MUST append a numbered migration.

Migration 2 MUST rename `inbox_items` to `legacy_inbox_items` in both the workspace and shared
fallback databases, including when the table is empty. Row contents and indexes survive the rename.
If migration 2 is pending, the opener MUST check for tables, indexes, and views named
`legacy_inbox_items` case-insensitively before changing the journal mode and again under the
writer lock. Triggers occupy a separate namespace and survive the archive rename. If the archive
name is already in use when opening a pre-upgrade database, the opener MUST preserve the database
and report the database path, each conflicting object's name and type, and how to proceed.

The archive reserves the name `legacy_inbox_items`. Rename or recreate each conflicting object
under a different name, preserving any dependents, then reopen the database.

Rows written through the removed `InboxService` API stay in the archive with their original
lifecycle state and acknowledgement timestamps. Open the upgraded database in SQLite to read them.

Migration 6 appends the host-process evidence columns of [§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)
to `agent_sessions` (`host_process_kind`, `host_process_pid`, `host_process_start_time`,
`host_process_detail`, `host_process_observed_at`). Every existing session keeps `NULL` in all five:
no hook has recorded evidence for it. Verified by the `host-process evidence migration` case in
`libs/core/src/storage/db.migration.test.ts`.

Migration 7 appends the suspension columns of [§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)
to `agent_sessions` (`host_process_surface`, `suspended_at`, `suspension_expires_at`). Existing
sessions keep `NULL` in all three: none is suspended. Verified by the migration cases in
`libs/core/src/storage/db.migration.test.ts` and `db.released-shapes.test.ts`.

Migration 8 adds `fence_<table>_insert`, `_update` and `_delete` triggers to the nine current tables
a lock-unsafe release writes, and to `inbox_items`, which it creates empty if absent. If an index or
view already has that name, the migration leaves it and adds no inbox table. Verified by
`libs/core/src/storage/db-mixed-version.test.ts`.

Migration 9 (_current_) repairs session end times. Migration 5 copied the dormancy time of each
`dormant` session, stored in seconds, into `closed_at`, which holds milliseconds
([§6.1](#61-session-identity)). Migration 9 multiplies by 1000 every `closed_at` below `1e11`, which
is too small to be a millisecond time, and leaves every other value alone. It therefore heals both a
database that already recorded migration 5 and one that runs both in the same open. Verified by the
`session end time repair` case in `libs/core/src/storage/db.migration.test.ts`.

Migration 10 (_current_) indexes `session_event_state` by `(event_id, session_id)`, so that the
per-event projection lookups of delivery and acknowledgement do not scan the table
([§9](#9-delivery-lifecycle)). Rows are unchanged.

Migration 11 (_current_) moves every row of `materialization_retry_outbox` to the events package
([retained observations](#retained-observations)), in the order the rows would have completed. An
upgrade **MUST NOT** lose or reorder waiting retries. Each monitor's oldest keeps its last error, gets a
fresh set of attempts, even if it had stopped, and is due at once. The old table stays, empty, and a
trigger refuses every insert into it. An older process that is still running therefore finds nothing to
retry, and rolls back a batch that it cannot save, so its source reports the changes again. Without
the trigger it would queue retries that nothing reads. The events package's tables are created just
before this migration, so a database refused by an earlier one gains none of them. Verified by
`libs/core/src/storage/retry-migration.test.ts`.

Migration 12 (_current_) moves the held batches in `monitor_state.notify_state` to the events package
([§4.7](#47-held-work-serializability-current)). An upgrade **MUST NOT** lose or reorder held
observations, or change a batch's deadline or the monitor's other timing. State that cannot be read stays
where it is, so that its monitor still reports it (§3). A trigger refuses every write that puts a batch
into `notify_state`. An older process that is still running therefore sees no batch, and rolls back an
observation it would hold, so its source reports the change again. Without the trigger it would save a
batch that nothing reads. Another trigger refuses to retire an ephemeral declaration while the package
holds its observations, because an older process would leave them there without a receipt (§6.4). Verified
by `libs/core/src/storage/held-migration.test.ts`.

```sql
SELECT * FROM legacy_inbox_items;
```

The archive is outside the runtime delivery pipeline. The replacement session and event commands
require a running daemon and work with runtime deliveries (§12).

**Mixed-version limitation.** A pre-ledger release can open a migrated database. Migration 8
provides the empty `inbox_items` table it expects, so its startup statements change nothing.
Core 0.15 and 0.16 can still write rows to that table through their `InboxService` API; current code
ignores them. The table has its own primary-key index. Named indexes carried by the archive keep
their names, so repeating `CREATE INDEX IF NOT EXISTS` with one of those names leaves it attached to
the archive.

**Lock-unsafe releases.** Core 0.11 through 0.13 (CLI 0.9 through 0.11) tightened file modes after
opening SQLite, which released its POSIX locks (§3.1). When another process then closes its
connection, it believes it is the last one and removes the WAL the older process still uses. Later
commits from the two processes overwrite each other and can corrupt the database. The migration 8
triggers make every row insert, update and delete from such a process fail with a message to
restart it on the newer release, so it never reports a write that is then lost. The triggers
recognize those releases by the SQLite version they bundle, 3.49 or older. Releases from core 0.15
on tighten modes before opening SQLite, bundle a newer SQLite and can still write. A migration that
rebuilds a fenced table MUST recreate its triggers.

The version test also refuses row writes from core 0.10 and earlier, and from any other tool
linked against SQLite 3.49 or older. Reads are not refused, but a running lock-unsafe process may
read stale data or fail with `database disk image is malformed` until it is restarted. The database
file itself is intact.

These cases are not covered:

- The older process already lost the shared WAL before migration 8 committed, for example because
  a lock-safe release or another lock-unsafe process opened and closed the database first.
- A current process is killed while its commits are only in the WAL, and the older process then
  exits before any other process opens the database. The older process deletes that WAL.
- Migration 8 commits while an older process is recording a batch of observations. That process
  saves the source checkpoint first and writes the events in later commits, so the remaining events
  are refused after the checkpoint has advanced, and they are lost.
- An older process that is reading while a current process opens the database can crash with
  `SIGBUS`, because the opener resets the shared-memory file. Committed events survive.
- CLI 0.13 (core 0.15 and 0.16) reads files for `file-fingerprint` in the process that holds the
  database open. If a monitor's glob matches the database or its `-shm` file, that process loses
  its locks too, and the triggers do not refuse its writes.

Stopping every process of an affected release before upgrading, and starting none afterwards,
avoids the last four. The first can already have happened before the upgrade.

Migration 3 adds the workspace command journal tables and preserves compatible tables and rows
already created through a sidecar alias
([008 §4.2](./008-reliability-process-hygiene.md#42-the-restart-sweep-current-linux-and-macos-cleanup-for-command-poll-adjacent-hygiene-remains-target--426)).

Migration 4 adds the external receipt and object-sequence tables and their unique indexes (§15).

After setting up the connection, every opener MUST check the ledger under an immediate writer
transaction, including when the initial check found the current version. Each pending migration
commits its changes with its ledger entry. A failed migration leaves its starting version intact.
Concurrent openers resume at the last committed version. Opening a current database applies no
migrations. Opening a newer database MUST report the path and both version numbers.

For example, a version 0 database remains at version 0 if the second table rebuild in migration 1
fails. A later successful open commits both rebuilds with version 1 before applying migrations 2,
3, and 4. `storage/db.migration.test.ts` checks rollback, fresh and current opens, concurrent opens
from versions 0 and 3, future-version refusal, archival of queued and acknowledged rows, journal
creation, receipt schema creation, and pre-ledger startup DDL after archival.
`storage/db.released-shapes.test.ts` exercises released schemas and their retained rows.

## 4. Notify Dispatch

Notify dispatch converts observations returned by a source into emitted observations that should become durable events.

### 4.1 Default notify behavior

If a monitor omits `notify`: `high` urgency **MUST** default to `debounce` with `settle-for: 15s`; `normal` urgency **MUST** emit immediately (no notify config applied); `low` urgency **MUST** emit immediately.

This default is part of the runtime contract and explains why high-urgency signals are not delivered the instant a single source observation appears.

#### Effective urgency (source salience within the authored band)

A monitor's `urgency` frontmatter is an authored **band** `lo..hi` (see
[001 §3.2](./001-monitor-definition.md)); a bare scalar is the degenerate band `x..x`. A source
observation **MAY** carry an optional `salience` (see [003 §2.3](./003-source-plugins.md)) — the
source's domain judgment of how interrupt-worthy _this_ observation is (PP3 — a domain observation,
not runtime reasoning). It is named `salience`, not `urgency`, because `urgency` stays the
monitor-level policy knob.

For each observation, the runtime **MUST** resolve the **effective urgency** as:

```
effective_urgency = clamp(salience ?? band.lo, band.lo, band.hi)
```

- No `salience` → the band's low bound (the authored base / default urgency).
- `salience` inside the band → it escalates (or de-escalates) within it.
- `salience` outside the band → it is clamped to the nearest bound (above → `band.hi`, below →
  `band.lo`).

Notify dispatch **MUST** evaluate the default notify behavior against the **effective** urgency, and
event materialization ([§5.1](#51-derived-defaults)) **MUST** persist the effective urgency.

Because a degenerate band (`lo === hi`) clamps every salience back to the single authored level, a
monitor authored with a bare scalar `urgency` can **never** be escalated by a source — preserving PP5
(urgency stays user-controlled) and full backward compatibility. Escalation is therefore always an
explicit, visible authorial grant: the runtime only ever escalates within a band the author wrote.

##### Debounce interaction: escalation flushes the whole held batch early

When an **escalated** observation (its effective urgency exceeds the band's low bound) arrives while a
debounce batch is **held**, the runtime **MUST** flush the _entire_ held batch — the already-held
observations plus the escalated one — immediately, rather than waiting for the batch's `dueAt`. The
runtime **MUST NOT** split the batch (emit only the escalated observation and keep the rest held):
splitting risks ordering confusion across the durable event stream. Held-first ordering is preserved.

##### Held work is stored before newer immediate work (_current_)

When `notify` is omitted, a band that reaches `high` mixes held and immediate observations. An
observation that emits immediately **MUST** first flush the monitor's whole held batch, held
observations first, in the same transaction. This also applies between observations of one poll or
watch batch, and to a batch held before a restart. Otherwise the older observation would be stored
last: its snapshot would become the baseline for the next diff, and a stale state would be delivered
as the newest change. An early flush does not shorten the claim settle window of
[§9.1](#91-high-urgency), which starts at acquisition.

For example, on a `normal..high` monitor a file is deleted (`high`, held) and recreated three seconds
later (`normal`). Both events are stored at the second poll, the deletion first. No other strategy
mixes the two: explicit `debounce` holds every observation, `throttle` holds none, and `rollup` keeps
one batch in arrival order. Verified by `runtime/held-batch-order.test.ts`.

Verified: `libs/core/src/runtime/types.ts` — `defaultNotifyConfigForUrgency()`: returns `{ strategy: 'debounce', 'settle-for': '15s' }` for `high` urgency, `undefined` (immediate) for all other urgencies. `libs/core/src/runtime/service.ts` — `effectiveObservationUrgency()` resolves the clamp; `dispatchNotify()` evaluates notify against the effective urgency and performs the whole-batch early flush on an escalated observation.

### 4.2 Throttle semantics

For `throttle`: the first observation after any suppression window emits immediately; further observations inside the suppression window are dropped; `suppressedUntil` is updated from the emitted observation time and capped after a clock step (§2.1).

A dropped observation is discarded for good. The runtime **MUST NOT** hold it or emit a trailing
event when the cooldown ends, even if the watched state then differs from the last emitted one. The
source's own baseline still advances, so the next emitted change is computed by the source and the
delivery diff against what each already saw or delivered, without the intermediate values.

No discard count is persisted in notify state, whose stored format is unchanged. The batch history
row (§15) of a tick that discards records `throttleDiscarded` and `throttleSuppressFor`, and
`monitor explain` (§10.7) sums them, newest first, back to the latest `triggered` row that saw
observations (whose own discards count) or that records a `notify-policy-edit` drain. A failed run's
`errored` batch row (§15) counts the same way: its discards are summed, and it ends the sum if it saw
observations and emitted. A discard
under a different `suppress-for` also ends the sum, and a monitor that is no longer `throttle`
reports none. The sum reads at most 10,000 such rows and reports `at least N`
when that limit is reached. The row is best-effort audit: a span that writes no batch row is not
counted. Verified: `libs/core/src/runtime/throttle-discard.test.ts`.

_Open:_ whether a cooldown should end with one trailing event carrying the latest state is
undecided (issue #907).

Verified: `libs/core/src/runtime/service.ts` — `dispatchNotify()`; the rule itself is `advancePace()` in `libs/events/src/pace.ts` ([009 §4.3](./009-events-package.md)).

### 4.3 Debounce semantics

For `debounce`: incoming observations are accumulated in a pending batch. For a poll, the incoming deadline is source-return time plus `settle-for`; the runtime records that instant at millisecond precision independently of the tick's observation timestamp. When joining a held batch under the same policy, its deadline is the later of the existing and incoming deadlines, including when an older deferred result arrives after a newer observation. Other producers retain their existing timing rules. A later runtime tick at or after the deadline flushes the full pending batch, including a tick whose `observe()` fails (§2.6), once any retained work ahead of it has drained (§2.7). Pending debounce state written before acquisition timestamps existed retains its stored deadline, since the source's elapsed time cannot be recovered. Escalation and a newer immediate observation (§4.1), and policy edits (§4.6), may flush earlier. After the system clock steps back, the stored deadline is capped (§2.1). An observation that cannot be serialized is not accepted into the batch and does not reset `dueAt` (§4.7). This means natural debounce delivery is bounded by both the configured settle interval and the daemon's tick cadence.

Verified: `libs/core/src/runtime/service.ts` — `dispatchNotify()`; the rule itself is `advancePace()` in `libs/events/src/pace.ts` ([009 §4.3](./009-events-package.md)).

For example, a source returning at 12:00:05.123 with a 15-second debounce has a natural deadline of 12:00:20.123, regardless of when its tick began. `poll-admission.test.ts` checks delayed acquisition, the deadline, and reopening the store.

The pending debounce state uses the `PendingDebounceState` shape: `{ observations: StoredObservationEnvelope[]; dueAt: string }`.

Verified: `libs/core/src/runtime/types.ts` — `PendingDebounceState` (lines 137–140).

### 4.4 Scheduled-rollup Pace mode (_current_)

> **Status: current** (G12; capability C44, resolved in the monitoring capability study
> [`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S5.2). The authoring surface lives in [001 §3.6](./001-monitor-definition.md).
>
> Verified: `libs/core/src/runtime/service.ts` — `dispatchNotify()` and `rollupWindowOpens()` implement steps 1–6 below
> (accumulate into `notifyState.pendingRollup`; evaluate the `window` cron via `cronMatchesDate`
> in the configured `timezone`; flush the whole batch and clear state on a non-empty window; no
> delivery on an empty window; one materialized event per accumulated observation). The
> accumulation batch is stored as [§4.7](#47-held-work-serializability-current) says (`PendingRollupState`,
> `libs/core/src/runtime/types.ts`) and hydrated with the §3 `effectiveUrgency` backfill on
> restart. Proven by `libs/core/src/runtime/service.test.ts` ("rollup Pace mode": durable
> accumulation across ticks without between-window delivery; window flush+clear; empty-window
> no-delivery; restart-safety of the batch) and the `validate` tests named in
> [001 §3.6](./001-monitor-definition.md).

**Overview.** The `rollup` strategy accumulates all shaped observations produced between delivery
windows and flushes them as a single composite delivery when the next window opens — for example, a
9am weekday digest. It is the third Pace mode alongside `debounce` (settle on quiet) and `throttle`
(suppress within a fixed window). Where debounce and throttle are reactive (a change triggers the
clock), rollup is _proactive_: the delivery schedule is fixed by the author, not by change frequency.

**The three-clocks principle (§1.1.3) applied to rollup.** Rollup makes the independence of the
three clocks especially visible:

- **Observation clock** — how often the source polls (e.g. every hour). Can be as slow as the
  delivery window or slower; there is no requirement to poll at low latency when delivery is a daily
  digest. This is the key cost advantage of rollup: the author **SHOULD** relax `watch.interval`
  to match the delivery frequency (see [001 §3.6](./001-monitor-definition.md)), reducing both
  observation cost and token cost without changing the delivery outcome.
- **Pace clock** — the rollup window schedule (e.g. `0 9 * * 1-5`). Determines _when_ the
  accumulated batch is flushed. Independent of how often the source observes.
- **Delivery clock** — when the agent next reaches a delivery lifecycle (§9). The flushed batch
  lands in session projection and is picked up at the next appropriate lifecycle, independent of
  when the window opened.

**Runtime semantics (target):**

1. **Accumulation.** Each observation produced since the last window flush is appended to a durable
   accumulation batch in `monitorState.notifyState` (analogous to `pendingDebounce` but without a
   `dueAt` reset on each new observation — the flush time is schedule-driven, not settle-driven).
   Observations are accumulated across daemon restarts; the batch **MUST** survive a restart.
   An observation that cannot be serialized is not accepted into the batch (§4.7).

2. **Window evaluation.** On each runtime tick the runtime evaluates the monitor's `window` cron
   expression against the current time using the configured `timezone` (defaulting to `UTC`). The
   window fires at most once per minute (same guard as the schedule source, §2.2). Only the last fired
   minute is stored, so there is one exception for windows in adjacent minutes: a slow poll that began in
   an earlier minute and returns after a later one fired is delivered at once, even if its own minute had
   already fired. No event is lost or repeated. If the window
   matches and the accumulated batch is non-empty, the batch is flushed as a single composite
   emission and the accumulation state is cleared. The window marker, pending-batch removal,
   materialized events, and retry-outbox admission commit in one immediate transaction. A state or
   outbox failure leaves the prior pending batch and marker available for restart recovery.
   The authoritative read of the batch, minute marker, source checkpoint and observation time
   **MUST** occur after acquiring that immediate writer lock. A preliminary scheduling read cannot
   supply the persisted decision. A competing poll/watch/rollup admission that committed first
   participates in this fresh decision; an already-fired minute cannot flush newly held work again.
   Not-due evaluation preserves the locked current source checkpoint and `lastObservationAt` because
   it acquires no new observations. The successful event prefix and complete retry suffix share the
   batch clear/marker commit; retained work is successful admission, not completed materialization.
   Any state/outbox failure also rolls back projections, cursor seeds, snapshots, and the store's
   projected-recipient cache. Audit and Interpret run only after outer commit.

3. **Empty window.** If the window opens but no observations have accumulated since the last flush,
   the runtime produces no delivery (no empty pings — preserving C14), but still commits the minute
   marker. Closed-window checks retain their pending batch. Neither case creates routine no-change
   history. Even a non-emitting state write belongs to the transaction: failure preserves exact
   prior state, reports one monitor error/best-effort error history, and allows healthy siblings to run.
   Verified by `rollup-admission.test.ts`: independently owned competing runtimes before BEGIN,
   a reader opened before admission, retained-suffix barriers, rollback/reopen, and empty/closed-window
   error isolation. This does not add source leader election; §2 limits still apply, and the window
   check waits behind retained work (§2.7).

4. **Batch representation.** The flushed batch becomes one or more `monitor_events` rows (one per
   accumulated observation) rather than a single merged row, so the full event history is
   queryable. The runtime **MAY** synthesize a composite summary for the delivery payload. The exact
   materialization shape is left to the implementation within these constraints.

5. **Relationship to urgency.** Urgency applies to the _accumulated_ observations individually.
   The effective urgency of the flush follows the most-escalated observation in the batch if the
   batch is flushed as a unit. If materialized as individual events, each event carries its own
   effective urgency.

6. **No per-change interrupts.** Except for the effective-policy-edit boundary in §4.6,
   a monitor with `strategy: rollup` **MUST NOT** deliver anything outside a window opening. Observations accumulate silently between windows. This is the defining
   property: the author trades per-change interrupts for a predictable delivery schedule.

**Relationship to the Pace stage (§1.1.1).** Rollup is entirely on the **shared** side of the
seam: accumulation, window evaluation, and the flush decision are computed once for all recipients
before the per-recipient Diff stage runs. The flushed batch enters the normal materialization →
projection → delivery pipeline (§5 → §6 → §9).

**Cadence-relaxation note.** The most important operational consequence of rollup is that it
_permits_ relaxing the observation cadence without any delivery-quality loss. A monitor delivering a
9am daily digest wastes resources polling every 30 seconds — the capability study (C44, §S5.2)
explicitly names lower token and observation cost as a first-class motivation for the rollup mode.

### 4.5 Complete Pace mode reference (_current_)

> **Status: current** (all four rows reflect current behavior; the rollup row landed with G12).
> This section collects all four Pace modes in one place so authors and implementers can compare
> them. The modes are not hierarchical — each solves a different delivery-timing problem.

| Mode                  | `notify` strategy | Trigger for delivery                           | Cost profile                                   | Primary use case                                                 |
| --------------------- | ----------------- | ---------------------------------------------- | ---------------------------------------------- | ---------------------------------------------------------------- |
| **Immediate**         | _(omit notify)_   | Each observation emits immediately             | Highest (one delivery per observation)         | Low-latency streams; `high` urgency events after debounce window |
| **Settle (debounce)** | `debounce`        | First tick after the watched signal goes quiet | Moderate (burst absorbed into one delivery)    | Spec docs that are edited incrementally; noisy file changes      |
| **Throttle**          | `throttle`        | First observation after the suppression window | Low (at most one delivery per suppress window) | High-volume sources where the first change of a burst is enough  |
| **Scheduled rollup**  | `rollup`          | Window opening (cron schedule)                 | Lowest (observation cadence can be relaxed)    | Chief-of-staff digests; end-of-day summaries                     |

> Scheduled rollup landed with G12 — see §4.4 and [001 §3.6](./001-monitor-definition.md).

**The Pace set is now complete.** The four modes cover the full range of "when should a shaped
signal become a candidate for delivery" (§1.1.1): immediately on change, after the signal settles,
at most once per window, or on an author-defined schedule. No further Pace modes are anticipated at
this stage.

### 4.6 Effective notify-policy edits (_current_)

> **Status: current.** Refs #537; decision [#556](https://github.com/mike-north/AgentMonitors/issues/556#issuecomment-6665228377).
> An author-caused policy edit is a narrow early-flush exception to debounce settling (§4.3)
> and rollup's window-only rule (§4.4). It does not claim or acknowledge a delivery.

The runtime **MUST** reconcile effective pacing edits before source-due and active-watcher
skips, without requiring new source input. Reconciliation follows the monitor's retained-work
drain and waits while retained work remains (§2.7). Each held envelope's captured definition determines
its original policy. Effective policy includes the strategy, normalized duration, rollup cron
and timezone (default UTC), granted whole-batch escalation (§4.1), and
urgency/salience-dependent defaults when notify is omitted.
Equivalent duration spellings and explicit/default UTC are unchanged policies. A body/title edit
alone does not change pacing. The effective policy is compared over absent salience and all three
salience levels, so an urgency band edit only changes pacing when the resolved notify behavior
changes. A scalar urgency edit with unchanged explicit debounce retains its clock; a band edit
that changes the grant to flush a held batch early is an effective pacing change. This includes
observations resolving to immediate or throttle: escalation is tested before either branch.

On a changed policy, the runtime **MUST** flush **all** existing debounce/rollup holds before
observing new work under the edited policy. This covers debounce → immediate/throttle/rollup,
rollup → immediate/throttle/debounce, and effective parameter/default changes within a strategy.
Unchanged effective policy preserves normal clocks. Omitted notify at high urgency still means
15s debounce (§4.1), not immediate.

The flush uses each envelope's original content, effective urgency, title/source policy, payload,
observation timestamp and handling/Shape/Interpret definition. Observation body still takes
precedence over captured monitor instructions. Missing legacy effective urgency is backfilled
from the captured definition per §3; missing/invalid captured semantics **MUST** block recovery,
never borrow values from the new definition. Already-materialized rows remain immutable (#451).
Old holds retain their order; mixed legacy hold arrays use stable observation-time order, with
array order and then debounce-before-rollup as ties. Retired throttle suppression and rollup
minute guards **MUST** be cleared when adopting a changed policy; they cannot suppress accepted
old work or the new policy's first observation. Private persisted policy identity permits guard
reset across restarts; it is not an authoring field. Changes to that private encoding alone must
not flush unchanged captured work or reset its clocks; complete captured definitions still detect
real effective edits when older metadata omitted an escalation bit.

**Legacy identity learning (current).** If successful unchanged reconciliation finds no private
policy key on an existing scoped row, it **MUST** record the current effective identity under the
same owned writer boundary. This is metadata learning, not an edit: preserve all guards, holds,
observation clocks, opaque source state and materialized artifacts. It must not make observation
due or create a synthetic previous-state baseline for a fresh scope. A later known effective edit,
including after restart, can then retire its suppression/minute guards before new work. With no
historical key or held definition, edits before that first successful scan are unknowable and are
not retroactively inferred. Failed validation or identity persistence does not record a successful
key; existing compatible key encodings retain unchanged clocks.

**Source-baseline preservation (current).** Every notify-only reconciliation commit, including
retiring guards without held work and atomically draining holds, **MUST** update only notify-owned
metadata and its legitimate materialization artifacts. It must preserve the persisted
`source_state`, `last_fingerprint` and `last_observation_at` columns exactly, without decoding and
reserializing the source baseline. Source ingestion (poll results and watch batches, §2.4) retains
its existing ownership.
For example, a legacy raw JSON `null` baseline with a fingerprint remains `null` after a not-due
throttle `1h` → `1s` edit and SQLite reopen; the next actual source call receives `previousState:
null`, not `{}`. The edit neither makes observation due nor creates a fresh baseline. Failed
notify persistence rolls back held materialization and metadata together, preserving those same
source columns. This extends the source ownership rule in §3 and 003 §2 to effective edits;
`runtime/notify-only-baseline.test.ts` verifies tick/startup, guard resets, drains, rollback and the
next real source input across restart.

**Discovery freshness (current).** A directory scan supplies candidate file paths, not authority
for a later policy mutation. Tick and watcher startup **MUST** reread each authored definition
before its reconciliation transaction. Offline callers read synchronously. The daemon reads in an
isolated child ([008 §3.4](./008-reliability-process-hygiene.md)) and discards results whose
in-process definition authority changed during the reread. This read provides the definition
snapshot for reconciliation. An older scan delayed on another monitor cannot restore obsolete
pacing, drain newer held work, or reopen a gate blocked by a newer edit. Missing/invalid scan diagnostics likewise recheck the
captured file before closing its gate. File location is not identity (001 §2): if a live owner's latest
admitted definition for the **same monitor ID and workspace** has a different path, both locations
are reread. A valid current replacement protects admission from an obsolete path's disappearance;
cached contents alone never authorize it. A missing/invalid current replacement or unresolved source
still blocks. Two valid same-ID locations remain a fatal duplicate, not a cached-path preference.
Missing-definition diagnostics use this same scoped resolution, including current source/scope
validation for held work. Returning to a previously used policy or moving back to a previous location
remains legitimate. Fallback requires genuine absence evidence: a metadata query must report
ENOENT or ENOTDIR for the admitted location. A false boolean existence probe also represents access
or query failure and **MUST NOT** authorize replacement. Permission, other I/O or unclassified
metadata failures keep admission blocked with the original read diagnostic and retained holds.
Closing permission **MUST NOT** forget the current location to revalidate: repeated unchanged
tick/startup and captured-route discoveries remain blocked until that location is valid or genuine
absence permits moveback. A newly selected location that fails source resolution or reconciliation
also becomes the current location while blocked; subsequent file edits there are reread, not replaced
with cached contents. One current pathname belongs to the existing counted live ownership, separately
from open/closed permission. It contains no instruction snapshot or historical locations and retires
with the last watcher/poll/deferred-result lease. No retired location governs a future owner.
Established source/handling snapshots are not restarted or reconfigured; independent scopes continue.

**Atomic edit drain.** The runtime **MUST** own one synchronous immediate SQLite transaction,
reread current held state under that writer boundary, and commit the entire old batch's events,
projections, cursor seeds, snapshots and removal of corresponding holds together. No stale read
before the writer lock can authorize removal or replay. Event materialization units may nest as
savepoints; the edit drain must not join an externally owned transaction. This prevents two
runtimes from duplicating or overwriting one drain. A drain of held rollup work is a held rollup
flush outside any window: it uses the same store-owned runtime transaction as the not-due window
flush (§4.4), so a rollback also restores the store's last-projected recipient cache. Unlike the
window flush it commits no prefix and retains no suffix; any failure rolls the whole drain back. Optional Interpret runs after commit using
each event's own projected recipients. This does not guarantee exactly-once downstream effects
(000 NP2).

Unknown-source handling **MUST** inspect current workspace-scoped operational holds at source
resolution, not membership captured before an earlier monitor awaited. A live watcher may create
its first hold during that await. Existing admission closes on unresolved source even without holds;
with or without held work the failure is scoped and healthy siblings continue (§2.5), and any holds
remain. A watch batch cannot
advance under that invalid definition and is admitted only after valid reconciliation, or released
unadmitted on cancellation.

Any deterministic write failure **MUST** roll back every event and all original held/source/timing
state. The runtime reports the blocked edit through existing tick errors and best-effort history,
retains holds even if diagnostic persistence fails, and defers only that monitor's new observation
and source-baseline advancement. Healthy siblings and other workspace scopes continue. Restart or
another edit retries from durable captured state. Watcher acceptance is backpressured while
blocked: the consumer retains its current unaccepted batch and does not request another (§2.4).
Admission **MUST** re-read the current gate in the same synchronous turn as the durable mutation;
a definition captured before an `await` cannot authorize a later write. A waiting batch whose gate
closes before its mutation waits for recovery or cancellation. The admitted span's deterministic
writes finish before optional async Interpret can interleave another edit.

An edit drain and ordinary admission fail differently. Ordinary ingest and window flushes keep
their span contract (§2): a dispatched observation that cannot materialize is retained with its
ordered suffix for retry, or recorded as a drop when the outbox cannot retain it. An edit drain is
all-or-nothing: if any held envelope cannot materialize, the whole drain rolls back, the holds stay
held and the gate stays closed, and it records no drop and queues no retry. Work blocked at a closed
gate (a waiting batch or a retained poll result) has not been admitted, so it records neither. A
drop, including a hold refusal (§4.7), is a history outcome, never held work, so it neither keeps
the gate closed nor is drained by an edit. An outstanding drop stays outstanding across an edit unless the drain materializes an event
that supersedes it under the §2 rule.
Reconciliation can resume the batch when the target is unchanged. Its reconciled pacing and
urgency band govern future yields, with the execution and handling snapshot established at
factory creation. Admitting a different source scope retires the old watcher (§2.3).
Watcher startup **MUST** reconcile existing scoped watcher/evaluating-poll/deferred-result ownership
even when the current registered source has no watch factory. A failed drain, or an invalid scope
while held work exists, blocks watch batch admission and baseline writes. Valid recovery commits
previously accepted work before intake resumes. Startup leaves an observe-only scope without its own
live ownership untouched, even if other scopes have owners.
Successful startup drains **MUST** refresh the affected workspace's session
hook state after commit, even if the source never yields and no tick follows; failed transactions
must not publish an unread prefix. This rule does not introduce unrelated live-definition reload behavior.

Polling shares this boundary: concurrent rescans may reconcile a monitor while its `observe()` is
in flight. The runtime **MUST** recheck current admission before the returned result's deterministic
writes, applying current pacing with the established execution/handling snapshot. Only one source
observation may be in flight or awaiting admission per monitor/workspace. Once an operation
relinquishes that admission, its later completion/error reporting **MUST NOT** remove a successor's
slot or wake waiters as if that successor had finished. If reconciliation is
blocked, retain that returned result locally and finish the tick with an explainable error, so the
daemon can run a later recovery scan. A successful rescan drains the old captured holds and admits
the retained result before another observation or watcher factory can overtake its source baseline.
This local retention is not a durable recovery queue: before admission, the persisted source cursor
remains unchanged, so restart reobserves from that cursor under the existing source contract.

Watcher factory creation **MUST** reread the gate and cancellation in its synchronous creation
turn. Its full initial definition is the latest admitted definition at actual creation; subsequent
pacing changes preserve that established execution/handling snapshot. Outstanding polls precede
factory creation, including a startup overlapping polling without a failed edit.

Cached notify definitions **MUST** belong only to live watcher/poll admissions or locally retained
results. Removing a deferred result for handoff **MUST** release exactly its retained lease on
every invocation exit, including definition assembly or source-result argument getters failing
before ingestion starts. Other live watcher/poll owners keep their leases. Such handoff failures
remain visible as ordinary observation failures **after** the edit transaction committed; they
cannot claim the drained holds were retained or restore them. Poll completion and watcher teardown
release their ownership; cancellation/session close/suspension also retire unadmitted ephemeral results. Reaping cannot resurrect their timing/baselines
or keep private instruction snapshots as historical cache entries. Cleanup of this process-local
metadata does not delete durable holds, event history or diagnostics. Missing/invalid definitions
with operational work retain that work until valid reconciliation or its existing lifetime rules.

An invalid/unreadable/missing current definition **MUST** retain its operational holds and report
the blocking reason. Current source-scope validation at this boundary protects existing holds;
it does not introduce general observe-time preflight for monitors without held work. When a tick
or watcher startup rejects a scope (§2.0) that has durable holds or a retained poll result,
admission closes and a running watcher's next batch waits for valid reconciliation. Without
such held work, the rejection leaves an open gate available to a batch already requested, while an
existing block stays in force until valid reconciliation. Further source calls require a matching
live definition (§2.3). Retirement fences unaccepted batches; previously accepted holds retain their
ordinary recovery rules.

**Example.** At 08:00, debounce holds A at normal urgency with instructions X. At 08:00:02 the author
selects daily rollup and instructions Y. Reconciliation commits A immediately with normal/X and
its original 08:00 timestamp, before any new source observation. New B uses Y and waits for rollup's
09:00 window. If A's write fails, A remains held and B is not newly observed until the drain succeeds.

**Verification:** `runtime/notify-boundaries.test.ts` covers immediate/throttle escalation identity,
real watcher batch microtask races, synchronous acceptance before Interpret, and actual
hook-file refresh after idle/completed startup drains. `runtime/notify-policy-edit.test.ts` covers the transition/default/parameter
matrix, captured fields, unchanged clocks, missing/invalid definitions, SQLite trigger failures
(including a later batch event and hold removal), sibling/workspace isolation, watcher backpressure,
post-commit Interpret, actual owned-child SIGKILL before/after commit and independent-process stale
read reconciliation. Child probes load the same TypeScript source without invoking a package build.

### 4.7 Held-work serializability (_current_)

> **Status: current.** Refs #570, #575.

Debounce (§4.3) and rollup (§4.4) holds keep each observation envelope as one event of the events
package ([009 §8](./009-events-package.md)), in arrival order, until its batch goes out or is discarded.
A debounce batch's deadline is kept with them. Every change to a batch **MUST** commit in the transaction
that changes the monitor's state and saves what went out. `monitor_state.notify_state` keeps the other
timing. Verified by `libs/core/src/runtime/held-batches.test.ts`.

Envelopes are stored as JSON. An envelope that JSON cannot encode, such as a payload holding a
BigInt or a cyclic reference, would make every later state write for that monitor fail. The source
baseline would then never advance, the same batch would be observed again on every tick, and the
monitor would stop.

The runtime **MUST** check serializability once per observation, at **hold acceptance**: the
point where an observation would join `pendingDebounce` or `pendingRollup`. The check uses the
same serializer as the state write, so an envelope that passes stays serializable in every later
write of that hold. The check serializes the envelope separately from the write, so it covers
values that serialize identically each time. A non-deterministic accessor (a getter that returns a
BigInt only on a later read) can still pass the check and fail the write; the runtime does not
defend against that. The same rule covers both strategies and every path into a hold: poll and watch
span admission (§2), a deferred poll result admitted after a notify edit (§4.6), and a debounce hold
that starts on an escalated observation's urgency. Every one of them reaches the hold through notify
dispatch, which is where the check runs. An effective edit's drain and startup reconciliation
(§4.6) only empty holds, and a rollup window check on a tick that is not due carries over envelopes
that were already accepted; none of them adds a new envelope to a hold.

An observation that fails the check is **not held**:

1. It never joins the hold. The batch's other observations are unaffected: serializable siblings
   before and after it are held in their original order, and the hold's `dueAt` is not reset on
   its account.
2. The span's admission transaction (§2) proceeds. Its state write advances the source baseline
   past the batch, so the observation is not observed again, including after a restart, and later
   observations are accepted on following ticks.
3. It is a drop (§2): it gets one `errored` `observation_history` row with the drop identity,
   written inside that same admission transaction, before the span's batch row. If the
   transaction rolls back, the row, the state and every sibling's outcome roll back together, and
   the batch is decided again from the prior baseline. The row's `observationData.error` is
   `Observation "<title>" was not held for <debounce|rollup>: it cannot be serialized (<reason>).`
   The title and reason are each reduced to one terminal-safe line. The title is capped at 200 code
   points and the reason at 512. The stored row and JSON history keep the whole message; history and
   explain text, and explain's stage reasons, cap it at 512 code points, so the start of the reason
   always stays visible there, but a long reason (for example a deep circular-structure path) can be
   cut. If the serializer's reason cannot be read (it threw a value that cannot be
   converted to text), the reason is the fixed text `unknown serialization error`; building the
   message never throws.
4. The same message is reported where the path reports failures: the tick result's
   `erroredObservations` (`{ monitorId, message }`), or the watcher's `onError` callback. The
   report happens only after the admission transaction commits and the span has materialized
   (including any Interpret), so a callback that throws cannot lose work already committed, such as
   a debounce batch that flushed in the same dispatch. A throwing callback is ignored. A span that
   rolls back reports no refusal; it reports its own failure instead.

The span's batch row (§`observation_history`) counts a not-held observation in `observed`, adds
`notHeld: <n>`, and classifies only the remaining observations: a mixed span that holds a sibling
is `suppressed`. A span whose only observations were not held writes no batch row, because nothing
was held or emitted. Its `errored` rows are the outcome. The batch-row rules of §2 still apply to
the rest of the span: a span that also emitted carries both counts, for example
`triggered { observed: 3, emitted: 1, notRetainedCount: 1, notHeld: 1 }`, and a span whose
dispatched observations all failed writes no batch row.

A refusal **is** a drop. It is decided before materialization and never reaches the retry outbox,
but the observation is lost all the same. So it follows the one loss rule of §2: it has the same
drop identity as an observation the outbox could not retain, and doctor and explain count it as
outstanding until it is superseded. With an object key, that means a later event of the same key.
Without one, it means a later span that materializes an event and drops nothing. Quiet ticks,
holds and restarts do not clear it. The batch row keeps `notHeld` apart from `notRetainedCount`
because the two have different causes and remedies: a payload that cannot be serialized, versus
an outbox that cannot take the suffix. A positive value of either means the span dropped
observations, so that row supersedes no drop. Refusals recorded before this rule existed have no
drop identity and stay one-time reports; no migration can supply the watermark they lacked.

Hold acceptance applies only where an observation would be held. An observation that goes straight
to materialization is never checked here: immediate, throttle, an escalation that flushes a
debounce batch (§4.1), and an observation arriving on the tick a rollup window fires. If it cannot
be persisted as an event, it fails at materialization (§5), where §2 retains it for retry or drops
it. That is a separate outcome, decided by the materialization contract, not by this rule.

This rule does not make such payloads round-trip. A value JSON encodes lossily, such as an
`undefined` member (omitted) or a `Date` inside the payload (an ISO string), is held as it is today.
The check does not adopt the retry outbox's stricter plain-data domain
([retained observations](#retained-observations)).

Since a refused observation never enters a hold, it never contributes held work to an effective
notify edit's drain (§4.6) or to the admission gate that held work closes. The gate sees only
serializable holds, and a refusal cannot leave it closed.

**Example.** A debounce monitor's source returns `[Bad, A]`, where `Bad.payload` is `{ count: 10n }`.
The tick reports `Observation "Bad" was not held for debounce: it cannot be serialized (Do not know
how to serialize a BigInt).`, records that `errored` row, and holds `A`. The source baseline
advances. The next tick observes `B` and holds `[A, B]`; after the settle window both materialize.

**Verification:** `runtime/notify-hold-serializability.test.ts` covers debounce and rollup, each with
a BigInt and a cyclic payload, with and without a restart between ticks. Each case covers the
sibling held, the baseline advancing, the single `errored` row, and later observations
materializing. It also covers: a span whose only observation is refused; sibling order around a
refusal; an effective notify edit draining the accepted hold; the watch path's `onError`; the batch
row's `notHeld` count; title sanitization and the 200-code-point title cap; a refusal leaving the
hold's `dueAt` unchanged; a `toJSON` that throws an unconvertible value; a watcher `onError` that
throws while a due batch flushes; a deferred poll result admitted after a notify edit
(`runtime/notify-deferred-handoff.test.ts`); a span that mixes a refusal, an admitted observation
and a drop, counted once each in the batch row, with both losses outstanding; a span whose
admission rolls back reporting and recording no refusal, then refusing once on the retry; a refusal
row that cannot be written rolling its span back; a refusal leaving the admission gate open for a
running watcher when a later definition is rejected
(`runtime/edit-drain-admission-outcomes.test.ts`); the built
CLI's `monitor history` showing the reason of a long-titled refusal; and JSON-encodable payloads
(`undefined` members, Dates) still being held. `runtime/hold-refusal-loss.test.ts` covers the
refusal as outstanding loss. For a debounce and a rollup refusal, each with and without an object
key, doctor and explain keep reporting it through quiet ticks, a hold, newer history rows and a
restart. The keyed refusal also survives a flush of other keys, and each is cleared only by
supersession. It also covers: a span that materializes but refuses again, which does not clear an
unkeyed refusal; earlier and later siblings of the same key in the refusing span; and a retry of an
older sibling queued in that span, which does not supersede it. Through the built CLI,
`apps/cli/src/retry-diagnostics.test.ts` covers doctor and explain reporting a refusal, in text and
JSON.

## 5. Event Materialization

Each emitted observation becomes one row in the `monitor_events` table. The runtime **MUST** persist at least: `id`, `workspacePath`, `monitorId`, `sourceName`, `urgency`, `title`, `body`, `summary`, `payload`, `snapshotMetadata`, `snapshotText`, `diffText`, `objectKey`, `queryScope`, `tags`, `createdAt`.

**Event tags (_current_).** The reader **MUST** accept JSON arrays of strings, including the
legacy `[]` default. An event tag filter **MUST** match whole array elements. For example, a malformed
cell containing the JSON string `"alpha"` cannot match a filter for `alp`. Scope and session-baseline
predicates run before reading tags. History **MUST** return all matching rows and identify any
included event with damaged tags via `tagsError`. The `tags` array is empty on a diagnostic record
for compatibility with consumers of the event type. A direct lookup of that single event reports
its ID in an error.
Delivery selection **MUST** leave events with unreadable tags pending and continue to select readable
siblings, including when the delivery has space for only one event. If a cell is damaged after a
reservation, commit still accounts for the event identities already selected, including the net
endpoint and its suppressed siblings. `doctor` reports damaged tags on events visible to
workspace-level history and retains its monitor rollups. These reads leave the stored event and its
tags intact.
Verified by `libs/core/src/runtime/persisted-json-columns.test.ts` and `persisted-json-isolation.test.ts`.

The event row, every matching lead-session projection, any first-recipient cursor seed, and the
event's snapshot form one synchronous durable materialization unit. They **MUST** commit in one
immediate SQLite transaction or all roll back. Optional Interpret work begins only after that
transaction commits and remains best-effort; an Interpret failure cannot undo the deterministic
artifact.

Verified: `libs/core/src/runtime/service.ts` — `materializeObservation()`;
`libs/core/src/runtime/store.ts` — `insertEvent()`; and
`libs/core/src/runtime/transactional-materialization.test.ts`.

### 5.1 Derived defaults

If an emitted observation omits fields, the runtime **MUST** derive them as follows:

- `body`: observation body, otherwise monitor instructions
- `urgency`: the **effective urgency** = `clamp(observation.salience ?? band.lo, band.lo, band.hi)`
  (see [§4.1](#41-default-notify-behavior)). With no `salience`, this is the band's low bound (the
  monitor's authored base urgency). The persisted `monitor_events.urgency` is the same effective value
  notify timing used, so a held batch and its event rows agree.
- `summary`: observation summary, otherwise observation body, otherwise title
- `objectKey`: observation `objectKey`, otherwise the monitor ID
- `queryScope`: observation `queryScope`, otherwise `{}` — and if the observation sets `changeKind`
  (see [003 §2.3](./003-source-plugins.md)), the runtime adds `changeKind` to the stored
  `queryScope` so the source-agnostic lifecycle is filterable without each source duplicating it.
- `snapshotMetadata`: observation `snapshot`, otherwise `{}`

Verified: `libs/core/src/runtime/service.ts` — `materializeObservation()`.

### 5.2 Snapshots and diffs

An explicitly empty `snapshotText: ""` is a present snapshot, not a missing value. The runtime
**MUST** persist it and compute the prior-to-empty deletion delta for both shared history and a
newly projected recipient. A later nonempty observation diffs from that empty baseline. Only
`null`/`undefined` mean no snapshot. Verified: `runtime/empty-snapshot.test.ts` exercises
nonempty → empty → nonempty through the runtime and a late-joining lead session.

If an emitted observation includes `snapshotText`, the runtime **MUST**:

1. look up the latest stored snapshot for the same `(workspacePath, monitorId, objectKey)` triple
2. compute a textual diff if a previous snapshot exists
3. store the new snapshot in the same transaction as the event, projections, and cursor seeds

**Snapshot ordering (total materialization order).** The runtime **MUST** resolve
"the latest stored snapshot" to the most recently materialized retained row for its
workspace/monitor/object, independently of observation timestamps, ambient clock changes,
or process-local ULID factories. `monitor_snapshots.sequence` is a private SQLite
`INTEGER PRIMARY KEY AUTOINCREMENT`, allocated in the snapshot insert and its enclosing
materialization transaction. `latestSnapshot()` orders by `sequence DESC` only. Public
snapshot `id` values remain unique ULIDs; they identify rows but do not order them.

SQLite's single writer serializes allocations across connections/processes. A rollback
leaves no committed predecessor and may reuse its uncommitted allocation. Deleting any
committed rows, including the newest or all rows, does not reuse their sequence numbers;
a new snapshot follows the remaining history. Explicit integer keys survive reopen and
`VACUUM`. The sequence is private ordering metadata, not an external cursor or contiguous
counter. Existing event/projection/snapshot atomicity is unchanged.

A legacy snapshot table is rebuilt atomically under the schema migration's immediate
transaction. All public IDs, contents, timestamps, scope and event references survive;
explicit indexes and triggers are recreated without replaying insertion side effects.
The event and snapshot rebuilds share one trigger-preservation scope inside that
transaction. When either retained legacy table needs rebuilding, all persisted
main-schema triggers are temporarily suspended, including triggers owned by other
tables that reference either rebuilt table. Their exact stored SQL is restored only
after both final table names exist. A copy, index or trigger-restoration failure rolls
back the complete original schema and data. Already-current/new schemas do not churn
triggers; connection pragmas, public identities and ordering policies remain unchanged.

**Columns the current schema does not define are carried, never dropped** (_current_,
issue #569). The rebuild derives its target from the live table (`PRAGMA table_xinfo`),
not from a fixed column list. Columns the current schema defines take their current
definitions (§15); one the old table lacks takes its default. Every other column — one a
released version later stopped creating (0.0.1–0.3.0's `monitor_events.event_kind`), one a
later change adds in place, or one an operator added — is carried with its values, its
declared type and its default; an expression default such as `(datetime('now'))` is carried
as an expression, including one that ends in a line comment. A carried column keeps `NOT NULL` only when it has a default, because the
current writer never names it.

What the rebuild preserves, loses and refuses:

- **Preserved:** every column and its values; each carried column's type and default; the
  current definitions of current columns (including `id` uniqueness, which also covers a
  released `id TEXT PRIMARY KEY`); every explicit `CREATE INDEX` / `CREATE UNIQUE INDEX` and
  every trigger, recreated from its exact stored SQL.
- **Lost:** a carried column's collation (a `COLLATE NOCASE` column behind an explicit unique
  index then compares case-sensitively), and its `NOT NULL` when it has no default: the
  rebuilt column admits `NULL` where the old one did not, because the current writer never
  names the column and would otherwise fail every insert.
- **Refused:** any `UNIQUE` or `PRIMARY KEY` constraint other than the lone `id` key (inline on
  a carried column, or table-level; SQLite backs each with an automatic index that is not an
  explicit index and cannot be recreated, and a rowid-alias `INTEGER PRIMARY KEY` on another
  column has none to detect, so it is found through the column's primary-key position); any
  `CHECK` constraint, inline or table-level, found by scanning the stored table text with
  string literals, quoted identifiers and SQL comments blanked; any `REFERENCES` clause
  (found through `PRAGMA foreign_key_list`), since the connection enforces foreign keys and
  the rebuilt table would admit orphan rows the old one rejected; and a `STRICT` table (found
  through `PRAGMA table_list`), since the rebuilt table is not strict and would admit values
  the old one rejected. Dropping these would
  silently admit rows the table rejected, so the open stops with a `SchemaMigrationError`
  instead. The message names the table, and the column when one is identifiable (a `CHECK`
  that mentions no column is reported as "the table has a table-level CHECK constraint", and
  a `STRICT` table likewise names no column), and ends with the remedy: SQLite
  cannot drop a column or table constraint in place, so rebuild the table by hand without it (or
  restore the database), and the open will then proceed.

Since every column survives, every explicit index and trigger still resolves; the rebuild
drops none of them. Opening any database a released version wrote therefore succeeds without
losing an event or snapshot value.

A rebuild that cannot carry a row or column stops before copying and reports a
`SchemaMigrationError` naming the table, and the column when one is identifiable, for example
`Cannot migrate monitor_events to the current schema: column "id" has no value in a
retained row, and the current schema requires one. The database was left unchanged.`
This covers a generated column (its expression is not recoverable from table metadata),
a `UNIQUE`/`PRIMARY KEY`/`CHECK`/`REFERENCES` constraint it cannot recreate or a `STRICT` table (above), and a retained row
holding `NULL` in a column the current schema requires, with or without a default (a
released `id TEXT PRIMARY KEY` admits `NULL`). The error names the live table (and column, when one is identifiable),
never the scratch table. The schema transaction rolls back, so the database
keeps its original schema and data; the open fails the same way until that row or column
is repaired.

Retained rows receive sequence numbers in their **current hidden rowid order**. This is
an explicit bootstrap policy: it cannot recover chronology already lost before migration
(for example through historical `VACUUM`) or repair previously generated diffs. Reopening
an already migrated database is idempotent; simultaneous openers serialize the migration.
Older binaries can still insert their named columns, but their timestamp/ULID readers do
not gain the corrected ordering behavior. Event ordering is defined separately in §1.1.7; observation-history ordering and source
frontiers are unchanged by these sequences.

The renderer is chosen by the object's `change-detection.strategy` (003 §4.2/§11.3), via `buildDiff(previous, current, strategy)`:

- **Default** (`strategy` omitted, `text-diff`, `exit-code`, or anything else `buildDiff` does not recognize): a line-level unified-style representation capped at 20 changed lines, produced by `buildTextDiff`. If previous and current text are identical, `buildTextDiff` returns the empty string.
- **`strategy: json-diff`**: a **structural** diff — added/removed/changed elements or key paths, e.g. `- removed[number=430]: {"number":430,"title":"..."}` — produced by `buildJsonDiff`, capped at 20 diff entries with an explicit `… N more changes elided` marker (the `json-diff` analog of `buildTextDiff`'s line cap), and each rendered value truncated at 300 characters. This avoids `buildTextDiff` degrading a compact single-line JSON snapshot into a whole-line remove-all/add-all when one array element changes (issue #437) — the json-diff strategy already detects the change structurally; the rendered `diffText` no longer throws that structure away. Arrays of objects are diffed by element identity where feasible: a stable-key heuristic (trying `id`, `key`, `uuid`, `_id`, `slug`, `sha`, `number`, `name`, in that order, for a field that is a unique scalar on every element of both sides) first, then whole-element deep-equality matching (order-insensitive; added/removed only — no reliable identity to report a `changed` element against) when no such field exists; arrays of non-object elements diff positionally by index. Both identity-based matchers are themselves order-insensitive, but `hasChanged` is array-order-**sensitive** (it sorts object keys, never array elements) — so a pure element reorder renders an explicit `reordered` entry rather than an empty diff, preserving "change detected ⟺ non-empty `diffText`". `buildJsonDiff` falls back to `undefined` — and `buildDiff` then falls back to `buildTextDiff` — whenever either side fails to parse as JSON, identical to each `json-diff` source's own `hasChanged` fallback (003 §11.3/§4.2): this specific parse-fallback decision never disagrees between the two.

> **Known gap (not yet fixed): `command-poll`'s `ignore-paths` is not carried through to the renderer.**
> `command-poll`'s `json-diff` strategy MAY set top-level `change-detection.ignore-paths` (003
> §11.3) to strip noisy fields (e.g. a `duration`) BEFORE its own `hasChanged` comparison decides
> whether a change occurred. `buildDiff`/`buildJsonDiff` are not given `ignore-paths` and always
> diff the raw `snapshotText`, so an ignored field's churn still renders in `diffText` — and, in the
> worst case, can push the real change past `MAX_JSON_DIFF_ENTRIES` and out of the rendered output
> entirely, even though `hasChanged` correctly ignored that field when deciding a change occurred.
> Fixing this (carrying `ignore-paths` through the persisted snapshot metadata and stripping the
> same fields before rendering) is a follow-up, not implemented as part of issue #437.

Verified: `libs/core/src/runtime/service.ts` — `materializeObservation()`; `libs/core/src/runtime/store.ts` — `insertEvent()`, `collapseNetForClaim()`, `saveSnapshot()`/`latestSnapshot()` (private SQLite snapshot sequence); `libs/core/src/runtime/diff.ts` — `buildDiff()`, `buildTextDiff()` (cap at 20 lines), `buildJsonDiff()` (cap at 20 entries); `libs/core/src/runtime/transactional-materialization.test.ts` (rollback after cursor and snapshot failures).

This makes snapshot history an object-level concern rather than a monitor-level or session-level concern (SP5).

> **Pipeline model.** In the stage vocabulary of [§1.1](#11-post-processing-pipeline-model), the diff
> described here is the **shared object-level** diff against the latest stored object snapshot,
> retained on `monitor_events.diff_text` for `events list`/history. As of G10 PR-A the **delivered**
> Diff is computed **per recipient against that recipient's own baseline cursor**, right of the
> shared/per-recipient seam ([§1.1.2](#112-the-shared--per-recipient-seam)), and recorded on
> `session_event_state.diff_text`; the shared object-level diff here is its degenerate
> single-baseline case (a recipient at the shared baseline gets a byte-identical span).

### 5.3 Pending events keep the semantics they were observed under

> **Status: current.** Resolves issue [#451](https://github.com/mike-north/AgentMonitors/issues/451).

Editing a monitor's `MONITOR.md` (raising `urgency`, rewriting the body, narrowing a
`command-poll` filter) is routine, and an edit can land while events from the old definition are
still pending or while an observation is held in a notify batch.

**Contract.** A monitor event is delivered with the `urgency`, `title` and `body` it was
materialized under. An edit changes what _future_ observations produce; it never changes an event
already stored, and it never changes whether that event interrupts a turn. An observation held in a
debounce/rollup batch across the edit materializes under the definition it was observed under,
because the batch stores the whole definition snapshot with each observation.

This holds because of how the runtime is built, not because of a special case:

- `processObservation` writes `urgency`, `title` and `body` onto the `monitor_events` row from the
  observation's stored definition snapshot, and no code path updates those columns afterwards.
- Every delivery surface (the `turn-interruptible`/`turn-idle`/`post-compact` claims, the hook and
  channel renderers, hook state, `events` output) renders the stored row, its stored digests and its
  per-recipient diff. None re-reads the live definition. The live definition is read only to decide
  _when_ to observe and for `explain`/`scan` display.
- Observation, event and source timestamps stay as provenance.

**Diagnostic.** Each row also stores `definition_fingerprint`, a short hash of the parts of the
definition that decide what an event is, computed once at materialization (nullable, additive; `NULL`
on rows from before the column existed). Objects are hashed in canonical key order, so key order and
whitespace in the file do not matter (array order does).

| Included                                  | Why it can change a stored or delivered event                                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `urgency`, `urgencyMax`                   | the event's delivery urgency                                                                                                     |
| the body                                  | the delivered body when the source supplies none                                                                                 |
| `name`                                    | the delivered title ([§5.4](#54-event-title))                                                                                    |
| `watch`, except the scheduling keys below | source and configuration (command, query, globs, …) decide the payload and `objectKey`                                           |
| `shape`, `payload`                        | derive facts, render the snapshot and transform the payload before diffing, so they change the stored snapshot, diff and payload |
| `baseline-strategy`                       | stored on the event; decides how each recipient's catch-up span is collapsed                                                     |

| Excluded         | Why                                                                  |
| ---------------- | -------------------------------------------------------------------- |
| `notify`         | decides when events materialize, not what they contain               |
| `tags`           | a label used only to filter `events list`                            |
| `watch.interval` | legacy duration used for scheduling when top-level cadence is absent |

The top-level `cadence` stays out of the fingerprint. The schedule source's legacy `watch.cron` and `watch.timezone` stay included: the scheduler reads them, but that source
also writes them into its payload and `objectKey`.

`monitor explain`'s delivery stage compares the stored fingerprint with the current definition and
reports the **total** number of pending events that predate it (not bounded by `--limit`), with their
ids in `details.staleDefinitionEventIds`. `NULL` means unknown and is never reported. The diagnostic
is read-only and never gates, delays or alters delivery.

**Verified in:** `libs/core/src/runtime/definition-change.test.ts`.

### 5.4 Event title

> **Status: current.** Resolves issue [#449](https://github.com/mike-north/AgentMonitors/issues/449).
>
> Verified: `libs/core/src/runtime/service.ts` — `materializeObservation()`;
> `libs/core/src/runtime/event-title.test.ts` (the core rule) and
> `apps/cli/src/commands/event-title-transports.test.ts` (the same title on both transports).

The runtime — not the source — decides a materialized event's `title`:

1. the monitor's **authored `name`** (frontmatter, [001 §3](./001-monitor-definition.md)) when present;
2. otherwise the source-provided observation `title`, unchanged.

A source's title is written from the source's point of view and routinely embeds a configuration
detail (`command-poll` interpolates its `objectKey`, which defaults to the joined argv). The author's
`name` is the one human-written string that says what the monitor is _for_, so it is the headline the
recipient sees. Source identity always remains on `objectKey` / `payload`.

**What happens to the source's `title` depends on whether the observation carries its own `summary`
(the compatibility contract):**

| Observation                                                  | Named monitor delivers                                                                                                                                   | Nameless monitor delivers                     |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `title` only, or `title` == `summary` (every bundled source) | title = `name`; detail line = source title (via the derived `summary`, §5.1)                                                                             | title = source title; no detail line          |
| `title` + a **distinct** `summary`                           | title = `name`; detail line = `summary` — the source's `title` string does **not** appear in delivered text                                              | title = source title; detail line = `summary` |
| `title` + `body`, no `summary`                               | title = `name`; detail line suppressed (the derived summary equals the body, which the block already renders — [006 §4.2.1](./006-agent-integration.md)) | title = source title; body below              |

So for a **named** monitor whose source sets a title and a _different_ summary, the source's title is
genuinely dropped from delivered text. This is intended, not an accident: `summary` is defined as the
short per-object text for lightweight delivery surfaces ([003 §2.1](./003-source-plugins.md)), so a
source that supplies one has already said which string it wants surfaced. A source that wants its
title preserved should make `summary` carry that text — which is what every bundled source does.

Both injecting transports render the detail line beneath the title
([006 §4.2.1](./006-agent-integration.md)) — so a per-object source still names the object that
moved, and the delivered text stays self-sufficient.

Because the title is chosen once at materialization, it is **transport-independent** — the hook and
channel renderers ([006 §4/§5](./006-agent-integration.md)) cannot diverge on it — and it is what
`events list` and history display too.

Sources bound a **configuration-identity** `objectKey` they interpolate into their own title/summary
([003 §2.8](./003-source-plugins.md#28-an-objectkey-is-an-identity-not-a-headline)), so a nameless
monitor's fallback title is bounded for those sources; path-like keys are deliberately excluded there
and remain unbounded.

## 6. Session Projection

Persisted events are not directly tied to one session. They are projected into matching sessions via `session_event_state`. When an event is inserted, the runtime **MUST** project it into matching **lead** sessions only.

Current projection rules: an event in workspace `W` projects into lead sessions whose `workspacePath` matches `W` **and** into lead sessions whose `workspacePath` is `null`, representing global visibility. Subagent sessions are tracked but do not receive automatic event projection.

As of G10 PR-A, the projection step also computes each recipient's **per-recipient delta** — the shared event's shaped artifact diffed against that session's own baseline cursor (`session_object_cursor`, [§1.1.2](#112-the-shared--per-recipient-seam)) — and records it on `session_event_state.diff_text`. A session's first projection of an object seeds its cursor to the pre-event state (so a late joiner hears only changes after it registered); `markClaimed` advances the cursor to the artifact the recipient was shown. Legacy rows (materialized before G10) carry a `NULL` `session_event_state.diff_text` and fall back to the shared `monitor_events.diff_text`.

Verified: `libs/core/src/runtime/store.ts` — `insertEvent()` filters `sessionsForWorkspace(event.workspacePath)` with `.filter(candidate => candidate.role === 'lead')` and computes/records the per-recipient `diff_text` in the same projection loop (durable before any Interpret await). `sessionsForWorkspace()` returns sessions matching the workspace path **or** sessions with a `null` workspace path. Proven by `libs/core/src/runtime/per-recipient-diff.test.ts`.

### 6.1 Session identity

Opening a session with the same `(adapter, hostSessionId)` pair resumes the existing AgentMon session record instead of creating a duplicate. Closing a session marks it dormant (`status = 'dormant'`, `dormantAt` set) but preserves all history.

**Registration versus end (_current_, issue #536).** The daemon alone decides whether a session is
open or ended, by host timestamps, inside one write transaction. No client-side file or record
authorizes a reopen.

- An **explicit end** (`session.close`, driven by the host's session-end hook or `session close`)
  records the host's end time as the session's `endedAt` (wire `endedAt`, epoch milliseconds;
  omitted means now). An end older than the session's latest registration is stale and changes
  nothing, so a delayed end cannot close a resumed session.
- An **explicit registration** (`session.open` with `registeredAt`, sent by SessionStart and by
  `session open`) reopens an ended session only when it is later than the recorded end, and then
  clears `endedAt`. Equal or earlier registrations leave the end in force and return the ended row.
- A `session.open` **without** `registeredAt` — a delivery-side attach, a channel bind, or a client
  from a release that predates these fields — never clears an explicit end. Across an upgrade the
  migration adds `registered_at` empty and backfills `closed_at` from `dormant_at` for every
  dormant row: before this release an explicit end left only a dormant row, indistinguishable from
  idle dormancy, so both count as ended. Late hook activity therefore cannot reactivate a
  pre-upgrade session; the next SessionStart registers later than that time and reopens it.
- Delivery activity (a claim or a non-passive reservation) returns a `dormant` session that has no
  recorded end to `active` (issue #536: a hooks-only session that is still prompting is not dormant).
  It never reactivates an ended session, and it never ends a suspension: only a registration does
  ([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)).
- Dormancy by inactivity (§6.2) and retiring an expired suspension (§6.3) do not record an end, so
  later activity or attach may resume the session. Its reaped ephemeral monitors stay reaped.

Verified: `libs/core/src/runtime/store.ts` — `openSession()`, `endSession()`, `touchSession()`;
`libs/core/src/runtime/service.ts` — `closeSession()`; schema migration 5 in
`libs/core/src/storage/db.ts`. Proven by `libs/core/src/runtime/session-end-order.test.ts`
(including two connections and a database reopen) and the real-process case "never reopens an
explicitly ended session when recovery restarts the daemon" in
`apps/cli/src/commands/delivery-liveness.integration.test.ts`.

### 6.2 Inactivity retirement for unverifiable sessions (_current_)

> **Status: current** (Refs #312, #396). This is the interim bound for a session whose liveness
> cannot be verified, which today is every session, because no host surface is verified
> ([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttargettarget)). Inactivity does not
> show that a session has gone, so a session on a verified surface is exempt.

§6.1 makes a session dormant on an **explicit** close (the `session close` verb, driven by the host's
session-end hook). A session can also go away **without** an explicit close: the host is killed or
panics, or the end hook never fires. A session is **unverifiable** when it lacks `identified`
host-process evidence from a verified surface (no evidence, `unknown`, or an unverified surface).
For those sessions:

- `lastActiveAt` advances whenever the session is opened/resumed ([§6.1](#61-session-identity)),
  touched by a delivery claim or reservation, or declares a watch. The channel also requests
  activity updates on idle sizing previews ([§10.5](#105-exposed-socket-commands)).
- **A consumer's reads are activity (issue #808).** A session-scoped event listing (`events list`)
  and a successful acknowledgement (`events ack`) advance `lastActiveAt`, on the daemon socket and
  on the no-daemon store path alike, and return a session that inactivity retired to `active`. A
  headless consumer has no hooks, so polling its own session is its proof of life. A read never
  changes an explicitly ended or a suspended session, nor one retired with an expired suspension
  (§6.3): it is no evidence that a lost host process is back. A consumer that polls less often than
  the threshold, or never polls, is still retired; its next read revives it, but the watches reaped
  meanwhile stay reaped.
- The activity write of a read is best effort. An `active` session stamped within the last minute
  (or a tenth of a shorter in-process threshold) is not rewritten, so frequent polls take no writer
  lock. The write never waits for that lock, and a store that is busy, locked, full, read-only or
  failing I/O leaves the stamp for the next read. The listing still returns, and an applied
  acknowledgement is still reported as applied.
- On each tick, **before** evaluating monitors, the runtime transitions every unverifiable `active`
  session in the ticked workspace whose `lastActiveAt` is at or before
  `now − DEFAULT_SESSION_DORMANCY_MS` (default **30 minutes**), and which declared no still-active
  watch within that window, to `status = 'dormant'` (setting `dormantAt`), via the same path as an
  explicit close. Its **ephemeral monitors** are reaped
  ([007 §4.4](./007-agent-facing-interaction.md)), so a vanished session cannot keep firing watches
  or keep the daemon alive indefinitely ([008 §8](./008-reliability-process-hygiene.md)).
- If retirement encounters malformed notify state, the tick **MUST** report the affected monitor and
  workspace, roll back that owner's retirement, and skip its ephemeral evaluations for that tick.
  Other owners can retire and other monitors can proceed. Verified by
  `persisted-json-columns.test.ts`.
- This is a **per-session** transition and **MUST NOT** be conflated with the daemon-wide idle
  self-termination of [§10.2](#102-daemon-run--continuous-loop--unix-socket-server). A resuming
  session (`openSession` with the same `(adapter, hostSessionId)`) becomes `active` again with a
  fresh `lastActiveAt`, but ephemeral monitors reaped during dormancy are **not** resurrected.

The threshold is overridable in-process (the `AgentMonitorRuntime` constructor's
`sessionDormancyMs` option) for deterministic tests.

Verified: `libs/core/src/runtime/service.ts` (`sweepSessionLiveness()`, `sessionsDueForDormancy()`);
`libs/core/src/runtime/store.ts` (`staleActiveSessions()`, `touchSessionOnRead()`). Proven by the
dormancy cases in `libs/core/src/runtime/ephemeral-monitors.test.ts` and `host-liveness.test.ts`,
and for consumer reads by `libs/core/src/runtime/session-read-activity.test.ts`,
`apps/cli/src/commands/headless-consumer.integration.test.ts` (store path) and
`headless-liveness.integration.test.ts` (real daemon).

### 6.3 Session liveness by host process, and suspension (_current/target_)

> **Status: current** for recording host-process evidence (step 1). The suspension, resume and
> expiry mechanics (Refs #396) are implemented and tested, but **inert**: they apply only to a
> session on a **verified** host surface, and no surface is verified. Behavior of a released build
> under them is therefore **target**; every session follows
> [§6.2](#62-inactivity-retirement-for-unverifiable-sessions-current). The `Verified:` references
> below prove the mechanics with an injected verified surface.

On a verified surface, a session is **alive while its host process is alive**. There, activity, or its absence, is never a
liveness signal.

- **Liveness evidence.** When a session is opened or resumed, the adapter records the identity of
  the host process that owns it: a process id plus evidence that rules out process-id reuse, such as
  the process start time. The daemon decides liveness by checking that this exact process still
  exists. The check **MUST NOT** send anything into the host's conversation. A liveness probe that
  costs model input is out of contract, because after the host's prompt-cache window expires every
  probe would resend the whole conversation.
- **No inactivity reap.** While the host process is alive, the runtime **MUST NOT** make the session
  dormant, suspend its ephemeral monitors or reap them, however long the session goes without a
  hook or claim.
- **Explicit end.** A session end reported by the host ([§6.1](#61-session-identity)) — for Claude
  the `SessionEnd` hook, which also fires on `/clear` — reaps the session's ephemeral monitors as
  today ([007 §4.4](./007-agent-facing-interaction.md)). This stays the primary reap path; it is the
  only one while the host lives.
- **Host loss without an end.** When the recorded host process is gone and no end was reported, as
  after a crash or a killed host, the session becomes **suspended**. Its ephemeral monitors stop
  observing; they are not reaped. Suspension keeps their durable state: source state, snapshots,
  per-recipient cursors, delivery rows and held notify work ([§6.4](#64-held-notify-work-when-an-ephemeral-declaration-retires-or-suspends-currenttarget)).
- **Resume.** Opening the session again with the same `(adapter, hostSessionId)`, such as a host
  resume, records the new host process and re-arms its suspended ephemeral monitors. Each source
  resumes from its own durable state, so changes made while suspended are observed on the next
  tick rather than lost.
- **Final expiry.** A suspended session carries a fixed expiry, computed once at suspension as
  `suspendedAt + 7 days` (`DEFAULT_SUSPENSION_RETENTION_MS`; the runtime's
  `hostLiveness.suspensionRetentionMs` option overrides it) and stored on the session, so what
  `session list` and `doctor` advertise is what the sweep applies. A suspension past its expiry is
  retired on the next tick through the same close as an explicit end: ephemeral monitors are
  reaped and accepted notify work is recorded `discarded-on-retirement`
  ([§6.4](#64-held-notify-work-when-an-ephemeral-declaration-retires-or-suspends-currenttarget)).
  This is the owner's choice of a fixed time over a count cap. The daemon has no setting for it yet.
- **Unknown liveness.** A session with no evidence (headless `session open`), an `unknown` record or
  an unverified surface is never suspended. It is bounded by
  [§6.2](#62-inactivity-retirement-for-unverifiable-sessions-current) instead. On a verified surface,
  a process table that cannot be read at the check changes nothing.

**The check (inert until a surface is verified).** On each tick, before monitors are evaluated, the
runtime (1) retires suspensions past their expiry and stale unverifiable sessions (§6.2), then (2) for each `active` session whose evidence is `identified`
**and** whose recorded `surface` is on the daemon's own verified list, reads that process. A process
that is absent, or present with a different start identity, is gone; the session becomes `suspended`
(`suspendedAt`, `suspension_expires_at` set) and the poll admissions of its ephemeral monitors are
retired so no late result is admitted. The suspension write is conditional on the session still being
`active` with the exact process judged gone, so a resume that records a new host between the read and
the write wins. An unreadable table is not evidence of loss.

- **The verified list is code, not environment.** The daemon consults
  `VERIFIED_CLAUDE_HOST_SURFACES` (empty), or the `hostLiveness.verifiedSurfaces` runtime option that
  tests inject. `AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES` only lets a hook record evidence for
  a live trace; the daemon never reads it, so it cannot authorize suspension or retirement.
- **Suspension keeps durable state.** The ephemeral monitors stay `active` declarations that no tick
  evaluates while their owner is not `active`. `watch list` still lists them; source state,
  cursors, delivery rows and held notify work are untouched. The held-work barrier reads
  `owner-suspended`.
- **Resume.** `openSession` for the same `(adapter, hostSessionId)` sets the session `active`,
  clears `suspendedAt` and the expiry, and records the new host evidence. The watches observe again
  from their own durable state on the next tick, including after a daemon restart.
- **Explicit end while suspended** reaps as for an active session.
- **Advertised.** `session list` shows `suspended since <time>, expires <time>`; `doctor` reports a
  `suspended-sessions` check (informational) with each expiry.

**Host-process evidence (current, step 1).** When the Claude Code `SessionStart` hook registers or
resumes a session, it records on the session either `identified` with the host's pid and start
identity, or `unknown` with a reason. The start identity is the same token the process table
reports (008 §5): `/proc/<pid>/stat` start time on Linux, `ps` `lstart` on macOS. A later
comparison treats a pid whose start identity differs as gone.

- The hook walks up its own ancestry. It climbs only through processes it recognises as wrappers:
  shells and package-runner launchers. It identifies the first `claude` process it reaches. An
  npm-installed `claude` shows its interpreter (`node`) as its command name, so for `node`, `npm`
  and `npx` the walk also reads the command line (`/proc/<pid>/cmdline` on Linux, `ps -o args=` on
  macOS); one that runs the Claude Code entrypoint counts as a `claude` process.
- It records `unknown` whenever the answer is uncertain: a parent exits during the walk, the walk
  reaches pid 1 or its depth cap, an unrecognised process sits between the hook and `claude`, a
  second `claude` sits anywhere above the first (a host launched by another host, or a launcher
  wrapper), the walk does not finish within its 500 ms budget, the candidate's start identity or parent link changes while the walk confirms it, or a read fails.
- Detection is gated. Only the Claude Code CLI surface (`CLAUDE_CODE_ENTRYPOINT=cli`) has a
  detector, and it runs only for surfaces on a verified list that is **empty** until a live trace
  confirms how each surface runs its hooks. Until then every Claude surface records `unknown`. An
  internal environment variable, `AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES`, adds surfaces to
  the list for that trace. It is not a user setting, but any process can set it through inherited
  environment, so it is not a trusted source: it **MUST NOT** become an authority for retiring or
  suspending sessions. Step 2 (suspension on host loss) needs a trusted source for the verified
  list, such as a constant shipped in the release after a live trace confirms the surface.
- A refresh that carries no evidence keeps what an earlier hook recorded. A headless
  `session open` records nothing: such a session is logical only, its liveness is unknown, and it
  is never retired for host loss.
- `session list --format json` includes the evidence as `hostProcess` (with the `surface` that
  recorded it), and the text listing adds `host pid <n>` or `host unknown`.

Verified (steps 2 and 3): `libs/core/src/runtime/service.ts` (`sweepSessionLiveness`,
`suspendSession`, `HostLivenessOptions`, `DEFAULT_SUSPENSION_RETENTION_MS`),
`libs/core/src/runtime/store.ts` (`suspendSession`, `activeSessionsWithHostProcess`,
`expiredSuspendedSessions`, `openSession` clearing the suspension) and the `agent_sessions` columns
of migration 7 (§3.2). Proven by `libs/core/src/runtime/host-liveness.test.ts` (live host after six
hours; suspend and pause; reused pid; restart while suspended; resume re-arms across a restart;
expiry; end while suspended; unknown, unverified-surface, unreadable-table and environment-switch
cases never suspend) and by `held-notify-report.test.ts` (held work kept while suspended, released
after a resume, discarded at expiry).

Verified (step 1): `libs/core/src/process/host-process.ts` (`detectHostProcess`, `hostProcessLiveness`),
`libs/core/src/adapter/claude-host-process.ts` (`detectClaudeCodeHostProcess`), the
`agent_sessions` columns of migration 6 (§3.2) written by `openSession()` in
`libs/core/src/runtime/store.ts`, and `runSessionStartAction()` in
`apps/cli/src/commands/session.ts`. Proven by `libs/core/src/process/host-process.test.ts`
(the found case, multiple candidates, wrapper shells to pid 1, an unrecognised intermediary, a
missing parent, a reused or re-parented candidate, the gate) and the migration case above.

**Where suspension appears.** Suspension is a session status. Sessions have a third status,
`suspended`, beside `active` and `dormant`; `session list`, `daemon status` (`Suspended sessions`) and
`doctor` show it. A held batch of a suspended owner reports the barrier `owner-suspended`.
Per-watch `suspended` status in `watch list` and `monitor explain` remains **target**: today a reader
tells a paused watch from a running one by its owner's status.

Suspension is per session and is distinct from the daemon-wide idle
self-termination of [§10.2](#102-daemon-run--continuous-loop--unix-socket-server). For that rule a
suspended session is not active: it has no host to deliver to, so it does not keep the daemon
alive. Its durable state survives the daemon stopping, and a resume re-arms it.

### 6.4 Held notify work when an ephemeral declaration retires or suspends (_current/target_)

> **Status: current** for cancellation, explicit end and inactivity retirement (#667). The
> suspension and expiry rules (#636) are implemented and verified with an injected verified surface,
> but **inert** in a released build until a host surface is verified (§6.3).

Notify work that the runtime has accepted for an ephemeral monitor, such as a debounce batch or a
rollup window, **MUST NOT** be held indefinitely or discarded silently when the declaration stops
being evaluated.

- **Cancellation (current)** (`watch cancel`): the held work is recorded with the terminal
  disposition `discarded-on-cancel` at the moment of cancellation. The session asked to stop
  watching, so the work is not delivered after the cancel. The disposition is durable and appears in
  `monitor explain` and `doctor`.
- **Suspension (inert until a surface is verified, #636)** ([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)): the held work
  is kept with its original acceptance and timing. On resume it is released through the normal
  notify timing. A deadline that passed while suspended releases on the first tick after resume,
  ahead of and separate from what that tick newly observes. A rollup batch has no deadline of its
  own: it releases at its next window, as §4.4 requires, and a window that passed while suspended
  is not replayed. An ephemeral declaration carries urgency only ([007 §4](./007-agent-facing-interaction.md)),
  so the one hold a released build can create for it is the high-urgency debounce (§4.1).
- **Explicit session end and inactivity reap (current)**: `closeSession` and the inactivity reap of
  unverifiable sessions (§6.2) record `discarded-on-retirement`, visible in the same way as
  cancellation.
- **Expiry retiring a suspended session (inert until a surface is verified, #636)** records
  `discarded-on-retirement`. Events already materialized stay unread; retirement neither claims nor
  acknowledges them.
- **Sweep race (current)**: for both the inactivity reap and expiry, the retirement re-checks,
  inside its write transaction, the condition that listed the session. A session touched, resumed
  or suspended again since the sweep listed it keeps its watches and held work.
- After a cancellation, an explicit end or a retirement, no "held" entry may remain for the retired
  declaration in `doctor` or `monitor explain`. Suspension is not retirement, so its held work stays
  visible as held.

Each scoped disposition contains `monitorId`, `disposition`, `recordedAt` (an ISO timestamp)
and `observations` (the number of accepted observations discarded, summed across both hold kinds).
It replaces the held envelopes in the same SQLite transaction
as declaration retirement; session end also commits owner dormancy in that transaction. A failed
write preserves the active declaration and its accepted work. Every stored workspace route is
accounted for, including routes observed for a global owner. Already materialized events remain.
Repeated retirement preserves the first receipt. Receipts survive database reopen and are listed
independently of active declarations; they do not depend on observation-history retention.

Before replacing a hold with a receipt, retirement **MUST** validate its captured monitor, route,
pacing semantics, and effective urgency when present. An unreadable timestamp or incomplete capture rolls back retirement and
keeps the original row for diagnosis. Legacy envelopes that lack optional range-urgency fields
remain valid. Verified by `libs/core/src/runtime/held-notify-report.test.ts`.

Admission re-reads the ephemeral declaration and its declaring session under the immediate SQLite
writer transaction, before changing notify state, the source checkpoint or observation clock, or
materializing events. Both records must still be active and belong together. A result returned by
an outstanding observation, or an evaluation queued from an earlier declaration list, has no
admission authority after retirement. Held-work flushes use the same check. SQLite serializes these
checks and writes with retirement even when the poll and retirement use separate connections.

Verified: `libs/core/src/runtime/service.ts` — `discardRetiringNotifyWork`,
`cancelEphemeralMonitor`, `closeSession`, `sweepSessionLiveness`, `canAdmitEphemeralWork`,
`ingest`, `flushHeldNotifyWork`;
`libs/core/src/runtime/notify-admission-lifetime.test.ts` — both hold kinds across all three
retirement paths (the third is suspension expiry), write-failure rollback, queued evaluations and separate-connection observations,
writer-lock liveness checks, expired-owner refusal, no later emission, and database reopen;
`libs/core/src/runtime/suspended-held-work.test.ts` — both hold kinds suspended by the real sweep
across restarts, released once after a resume with the original acceptance or discarded at expiry,
unread events kept, and a resume, re-suspension or activity that wins over a stale sweep list;
`libs/core/src/runtime/held-notify-report.test.ts` — cancelled receipt diagnosis after reopen
and interrupted-close atomicity, plus real-hold diagnosis beside an existing receipt.

## 7. Unread, Claimed, and Acknowledged

For each projected event, the runtime tracks session-specific delivery state via `session_event_state`. These concepts are distinct (SP4):

- **Unread:** `acknowledgedAt IS NULL` in `session_event_state`. The session has not acknowledged the event.
- **Claimed (pending → notified) for monitor events:** `claim_started_at_ms IS NOT NULL` and the claim TTL has not elapsed. The event has been surfaced at least once at a delivery lifecycle. Implemented as `pendingEventsForSession()` (unacknowledged events with no claim-cycle start or a start at or before `now − claimTtlMs`). `firstNotifiedAt` records the **first** claim and is never overwritten: a repeat claim within a live cycle updates only `lastClaimAt` and `lastClaimLifecycle`; a claim after expiry also starts a new cycle. Every claim, first or repeat, advances the recipient's object cursor only forward (§1.1.2).
- **Acknowledged:** `acknowledgedAt IS NOT NULL`. The session explicitly marked the event read.

This distinction matters because a claimed event may still need user or agent attention later.

These timestamps record when the runtime applies the first and most recent claims. The runtime
writes them when committing a reservation or applying a direct claim. For reserved channel
monitor work, the channel requests a commit only after the send completes and the host confirms
the push within one shared deadline. Otherwise it releases the reservation without changing the
monitor claim fields ([006 §4.5.2](./006-agent-integration.md)). Direct-post offers have their own
claim transition during durable preparation ([006 §4.5.1](./006-agent-integration.md)).

Bulk acknowledgement selects every unacknowledged projection of the session, without reading
event contents, and excludes only rows held by an active reservation. It therefore acknowledges
projections for malformed tags as well as readable siblings, and **MUST** include net-suppressed
(§1.1.7) and Interpret-suppressed (§1.1.8) projections: no transport surfaces them, but
`events list --unread` shows them, so the caller must be able to clear them (issue #856). For
example, after a `net` monitor's value goes A → B → A, one bulk acknowledgement clears both the
delivered A event and the suppressed B event. Verified:
`libs/core/src/runtime/net-per-recipient.test.ts` and
`apps/cli/src/commands/delivery-state.integration.test.ts`.

Verified: `libs/core/src/runtime/store.ts` — `unreadEventsForSession()` (lines 435–452) and `pendingEventsForSession()` (lines 454–476); `libs/core/src/storage/schema.ts` — `sessionEventState` columns (lines 86–96).

### 7.1 Claim expiry (_current_)

> **Status: current** (Refs #468; origin #434).

A monitor event claim not followed by acknowledgment within the claim TTL returns to **pending**, while
remaining unread. Expiry never acknowledges. Delivery is at-least-once: each expired event follows
its urgency's next delivery point (§9), and cycles repeat until acknowledged.

- The single store-wide duration defaults to **30 minutes**. The shipped runtime reads
  `claim-ttl-ms` from the target workspace's existing coordination file; all daemon and offline
  runtime construction paths share that resolution. It is a positive safe integer in milliseconds,
  validated and loaded when opening the store; a running daemon must be restarted after edits.
  Coordination-only operations preserve the complete policy field line, including whitespace, without applying it, so lifecycle operations
  against an existing runtime and disabled-workspace quick exits do not validate replacement policy.
  Storage workspace selects policy independently of any optional observation-history query filter.
  Absence uses the default. SDK callers may supply `RuntimeStore`'s `claimTtlMs` constructor option.
  [005 §12.1](./005-cli-reference.md#121-hook-claim) defines units, validation and precedence.
- `session_event_state.claim_started_at_ms` stores the start of the current claim cycle with
  millisecond precision. A claim starts a new cycle only if there is no live cycle. A recap within
  the TTL does not renew it. `first_notified_at` remains permanent first-surfaced history for
  net-collapse decisions; `last_claim_at` and lifecycle still describe the latest claim or recap.
- Eligibility and reported delivery state use the same boundary: one millisecond before expiry
  the row is claimed; at `now − claim_started_at_ms >= claimTtlMs` it is pending. Reads compute
  expiry without mutating rows, so previews and diagnostics remain read-only. No timer or running
  daemon is required, including when the TTL passes during downtime.
- The additive migration preserves existing rows and backfills cycle starts from
  `first_notified_at * 1000` once. Reopening never overwrites a later cycle start.
- Acknowledged rows never become pending. In-flight reservations (`reserved-in-flight`) remain a
  separate mechanism: only a committed delivery starts a claim cycle. Monotonic recipient cursors
  and the original per-recipient deltas survive expiry and re-claim.

Verified: `libs/core/src/runtime/store.ts` — `pendingEventsForSession()`,
`deliveryStateForRow()`, `markClaimed()`; `libs/core/src/storage/db.ts` additive migration;
`libs/core/src/runtime/claim-ttl.test.ts` (all urgency boundaries, downtime and restart, repeated
cycles, acknowledgment, recap, lease independence and cursor ordering);
`libs/core/src/storage/db.released-shapes.test.ts` (released claim state and reopen preservation). Workspace configuration and daemon/offline agreement are verified by
`apps/cli/src/claim-ttl.integration.test.ts`, `apps/cli/src/claim-ttl-coordination.integration.test.ts`
and `apps/cli/src/local-state.test.ts`.

### 7.2 Direct posts and required acknowledgement (_current_)

`AgentMonitorRuntime.postMessage` creates a durable event and its projection atomically for one
existing, active lead session. It returns the event ID. The event is eligible immediately for
concrete delivery at `turn-interruptible` or in a `post-compact` recap. Both paths use the normal
delivery claim and reservation protocol. A post has no snapshot or object cursor. Posts appear
only in the recipient's session-scoped event list and use the reserved event identity
`message/post`.

When the optional request `key` is supplied, the runtime commits the key and event ID in the
same transaction as the event and projection. Keys are unique within the recipient's workspace.
A repeat with the same recipient, body and effective acknowledgement policy returns the original ID
without creating or changing a post, even after a restart or when the original session is dormant.
Reusing the key for a different request in that workspace fails. Different
workspaces can use the same key independently. A keyed request may pin its workspace explicitly.
The runtime looks for the original ID in that workspace before checking the recipient's current
registration. A new post requires the recipient to be registered in the selected workspace when
the write transaction runs.

| State             | Meaning                                                                                                    |
| ----------------- | ---------------------------------------------------------------------------------------------------------- |
| `pending`         | The initial delivery has yet to be claimed.                                                                |
| `delivered`       | The initial delivery was claimed.                                                                          |
| `resurfaced`      | At least one scheduled reoffer was claimed.                                                                |
| `needs-attention` | The acknowledgement deadline passed after the initial delivery and all configured resurfaces were claimed. |
| `acked`           | The recipient explicitly acknowledged the post.                                                            |

For a post requiring acknowledgement, committing the initial offer or a scheduled resurface
starts a new deadline using the persisted interval. Consuming a final needs-attention offer or committing the successful presentation of a truncated
post clears the deadline. The full post remains unread until acknowledged. Each scheduled
offer uses the same ID and body. Releasing or expiring a reservation before consuming the offer
leaves it eligible without spending the resurfacing budget. Hooks and channels consume rendered
offers before sending them to the host
([006 §4.5.1](./006-agent-integration.md#451-transport-state-semantics-reserve--commit--release)).
At the deadline
after the last allowed resurface, the event becomes `needs-attention` and is eligible for one
final delivery labeled accordingly. It remains visible as `needs-attention` until acknowledged.
With a zero budget the first deadline after initial delivery makes it `needs-attention`.
Posts without required acknowledgement are offered once. Recaps respect these eligibility rules.
Post eligibility and resurfacing are independent of the monitor claim TTL (§7.1). In a
session-scoped listing, a post's `deliveryState` remains `claimed` from its first delivery
until acknowledgement, and `messageState` reports its post-specific state.

Acknowledgement through `acknowledgeSession` or either delivery transport uses the existing
session event acknowledgement. After acknowledgement, no new offer can be reserved. If a previously
delivered post has an in-flight retry or final offer, explicit acknowledgement by ID may race with
that delivery. The transport may finish presenting the reserved offer, and the post stays
acknowledged. Bulk acknowledgement skips posts held by a live reservation, like other leased
events ([006 §4.5.1](./006-agent-integration.md#451-transport-state-semantics-reserve--commit--release)).
The timing policy and claim progress are stored with the projection and survive restart.
Interval and budget defaults and bounds are in [005 §18](./005-cli-reference.md#18-post--send-a-message).

Verified: `apps/cli/src/commands/post.integration.test.ts` exercises posting, claiming, listing
and acknowledgement over the local socket with a controlled clock and a reopened database. It also
checks ID recovery after a committed reply times out. `libs/core/src/storage/db.migration.test.ts`
covers legacy projections and keyed replay across database connections.

## 8. Hook State

Each session has a hook-state JSON file on disk. The file is written atomically (write to `.tmp`, then `rename`) to prevent partial reads.

Verified: `libs/core/src/runtime/service.ts` — `writeJsonAtomic()` (lines 45–50).

The hook state **MUST** include: `sessionId`, `updatedAt` (ISO 8601 string), unread counts for `low`, `normal`, `high`, and `total`, `hasPendingHigh`, `hasPendingNormal`, `hasPendingLow`, `latestHighTitles`.

`hasPendingHigh` becomes `true` only when at least one unread high-urgency event is pending (never claimed or its claim cycle has expired, §7.1) **and** its age is at or above the 15-second high-urgency settle window (`DEFAULT_HIGH_URGENCY_SETTLE_MS = 15_000`). This threshold deliberately mirrors the delivery condition used by `claimDelivery` at `turn-interruptible`. Pending direct posts follow §7.2 and set this flag without the monitor settle window.

`latestHighTitles` contains the titles of up to the 5 most recent eligible high-urgency events.

Closing or ending a session writes its file a last time. After that, the runtime **MUST NOT**
recreate the removed directory of a dormant session (issue #852), even if the directory is removed
while the runtime is refreshing it. A dormant session's file is rewritten only when more than
`updatedAt` would change. Dormant covers both an ended and
an inactive session; once activity makes it active again, the next write recreates the file. A daemon
that guarantees this reports `keepsRemovedHookState: true` in its `ping` reply.

The directory of a session that is not dormant, removed while the writer is running, **MUST** be
recreated on the next write. A session whose directory cannot be written is handled as a
refresh failure, below.

**Refresh failures (current).** Hook state is a projection that a later refresh rebuilds. A failure
to refresh it after the durable change has committed **MUST NOT** fail that operation: a claim is
still returned to its caller, and a session open, close or acknowledgement still succeeds. A tick
**MUST** continue to refresh the other sessions. The runtime reports the failure as a process
warning named `AgentMonitorsHookStateWarning`, once per session until the failure changes or a
refresh succeeds. Two paths report it differently: a direct post returns it as
`hookStateRefreshError` ([§7.2](#72-direct-posts-and-required-acknowledgement-current)), and reserving a delivery, which has
committed nothing, releases the lease and fails. Verified by
`libs/core/src/runtime/hook-state-failure.test.ts`.

Verified: `libs/core/src/runtime/service.ts` — `refreshHookState()` (lines 426–447): settle window check at line 430–432; `highUnread.slice(-5)` at line 441. `libs/core/src/runtime/types.ts` — `SessionHookState` (lines 121–129).

## 9. Delivery Lifecycles

The runtime supports three delivery lifecycles as the `DeliveryLifecycle` union type: `turn-interruptible`, `turn-idle`, `post-compact`.

Verified: `libs/core/src/runtime/types.ts` — `DeliveryLifecycle` (lines 18–22).

The runtime may receive a delivery-decision clock for deterministic evaluation. It applies to
eligibility previews, claims, reservations and diagnosis; reservation expiry still uses wall time.
When no clock is supplied, delivery eligibility uses the current time.

`AgentLifecycleEvent` is a broader union that also includes `session-opened`, `session-dormant`, `turn-ended`, and `pre-compact`. These additional events are used by the adapter hook map but do not correspond to delivery claim points.

Verified: `libs/core/src/runtime/types.ts` — `AgentLifecycleEvent` (lines 9–16).

**Retraction during a reservation (current).** An event can be retracted
([§2.8](#28-verify-artifact-ownership-current))
while a delivery that selected it is reserved. Committing that delivery **MUST** claim the events that
remain and skip the retracted ones. If the retracted event was the rendered endpoint of a `net` group,
the group's older events were never shown, so the commit **MUST NOT** claim them: they stay pending
and are delivered next. Verified by `libs/core/src/runtime/delivery-reservations.test.ts`.

**Backlog size (current).** Claiming, reserving, committing, acknowledging and retracting **MUST
NOT** fail because of the number of pending events. An id list of any length binds as one SQLite
parameter, within the same transaction and ordering as before. A preview renders every pending event,
and a hook repeats it under a fixed deadline, so the number of database statements it runs **MUST NOT**
grow with the backlog. Verified by
`libs/core/src/runtime/large-backlog.test.ts`.

**Claimed set equals rendered set (current).** For every delivery lifecycle, the runtime
**MUST** derive rendering and the committed candidate set from the same selected net-collapse
view. A concrete event is claimed only when rendered, or as an older net intermediate whose
endpoint is rendered. A normal/low generic reminder represents only its selected urgency-band
batch (§9.2–§9.3); its collapse **MUST NOT** replace a concrete endpoint rendered by the same claim.
Unrepresented groups **MUST** stay unread and unclaimed, with no suppression or cursor advancement,
so a later eligible claim can offer them, including after a restart. Claims never acknowledge.

For example, a net object's `v1` observed at `high`, followed by an urgency edit and `v2` at
`normal`, renders `v1` at `turn-interruptible` and leaves `v2` pending for the next normal reminder.
Normal groups whose endpoint would replace the selected settled high version in that full
`(monitorId, objectKey, workspacePath)` group are deferred; older normal intermediates may fold
into a rendered high endpoint, using durable materialization order to break equal-time ties.
An unsettled high version cannot justify consuming an intervening normal version. Another
monitor sharing only the object key remains independent and may
coalesce its reminder. At `turn-idle`, only the selected low batch is claimed. At `post-compact`,
only the groups represented by the ten rendered endpoints are claimed or net-suppressed; groups
outside the recap cap remain pending.

Verified: `libs/core/src/runtime/net-collapse-claim.test.ts` drives real monitor edits, claims and
reserve/commit delivery across all three lifecycles, checking durable `session_event_state`
projections and subsequent claims after closing and reopening SQLite. It covers single-monitor
urgency edits, multiple monitors sharing an object key, independent reminder coalescing and recap caps.

### 9.1 High urgency

At `turn-interruptible`, the runtime **MUST** deliver all pending high-urgency events that have aged past the 15-second settle window (`DEFAULT_HIGH_URGENCY_SETTLE_MS`). The delivery payload **MUST** summarize the concrete events (titles and summaries), not just emit a generic reminder. The `DeliveryClaim` will have `mode: 'delivery'` and include a populated `events` array.

For a poll with a recorded acquisition time, the age window starts when `observe()` returned, persisted separately at millisecond precision and retained across restart and materialization retry. The tick remains the event's observation time for provenance, ordering, cursors and history. Older events have no acquisition time: their source delay cannot be recovered, so the runtime uses the final millisecond of the recorded observation second as the best available bound. For example, a legacy event recorded at 12:00:00 is eligible at 12:00:15.999, not 12:00:15.998. After the clock steps back past the acquisition, the event is eligible at once (§2.1). The acquisition guarantee applies to observations recorded with the new timestamp; the legacy rule does not compensate for source delay. Hook-state eligibility and delivery diagnosis use the same origin. Direct posts retain their immediate eligibility (§7.2).

An acquisition at 12:00:05.123 is eligible at 12:00:20.123, not 12:00:20.122. `poll-admission.test.ts` checks this boundary for two recipients after reopening; `delivery-clock.test.ts` covers the legacy boundary and the shared decision surfaces.

Each element of the `events` array is a `DeliveryEventSummary` which carries: `eventId`, `monitorId`, `title`, `summary`, `objectDetail` (optional), `urgency`, `createdAt` (ISO-8601 string), `body`, `diffText`, `currentValue`, `currentValueTruncated`, and `newerEvent` (optional, [§9.5](#95-a-delivered-event-that-is-not-its-objects-latest-current)). The `body` field is the raw monitor body-instructions (`MonitorEventRecord.body`, set from `observation.body ?? monitor.instructions`). It carries what the agent should **do** when the monitor fires, so a delivery transport (e.g. hook, MCP channel) can surface the instructions, not just the title/summary. `summary` is the **recipient-visible** field (§1.1.8): the per-recipient Interpret digest when one was produced, otherwise the deterministic `MonitorEventRecord.summary` → `body` → `title` fallback chain — a digest is a prose reading of the change and is not guaranteed to name which object it is about. `objectDetail` is the **deterministic**, never-digest-replaced per-object detail (`MonitorEventRecord.summary`); a transport rendering per-object identity (e.g. `buildEventBlock`'s detail line, §5.4) MUST prefer it over `summary`, since `summary` can carry no object identity at all for a multi-object `prose` monitor. `objectDetail` is optional only so a hand-constructed `DeliveryEventSummary` (e.g. a test) may omit it; the runtime always populates it for a real delivery. The optional `diffText` field is the change summary — what actually changed at the observed source — and is **recipient-specific**: it is `session_event_state.diff_text`, the diff THIS recipient's own baseline cursor produces against the shared observation, not necessarily the shared latest-snapshot delta. The shared `MonitorEventRecord.diffText` is used only as a legacy fallback when a pre-G10 row's per-recipient column is `null`. `diffText` is absent when the event carried no diff at all (neither the per-recipient nor the shared value is present); a transport that surfaces it MUST bound it, since a raw diff can be arbitrarily large (issue #436).

**New value when there is no diff (_current_, issue #856).** The first change after a source
baseline has no earlier runtime snapshot, so it carries no `diffText`. For a `high`-urgency event
from `command-poll` or `api-poll` with no non-empty `diffText` and a stored snapshot, the summary
**MUST** carry that snapshot as `currentValue`, so the recipient can see what changed. It is absent
otherwise. `currentValue` is at most 4096 UTF-16 code units, cut at a code-point boundary, and
`currentValueTruncated: true` marks a cut value. A transport that renders it **MUST** bound it like
the diff and **MUST** frame it so it cannot pass for the transport's own text
([006 §4.2.1](./006-agent-integration.md)). It holds the same text a
later diff would be computed from (stdout or the response body), and no additional redaction
applies to it. Verified: `libs/core/src/runtime/high-urgency-value.test.ts`.

Verified: `libs/core/src/runtime/service.ts` — `claimDelivery()` turn-interruptible high branch: `settledHigh` filters by age, payload includes `summarizeEvents(...)` and a full `events` array with `body: event.body` and the recipient-specific `diffText` (`perRecipientDiffsForSession`, falling back to `MonitorEventRecord.diffText`).

#### 9.1.1 Cross-monitor coalescing window (issue #441)

> **Status: current** (issue #441, hardened by PR #456 review). Two monitors watching overlapping
> state — e.g. a high-urgency label monitor and a normal-urgency review-queue monitor both firing
> off the same underlying change — previously interrupted a session TWICE for one action: a
> settled-high delivery in one `turn-interruptible` call, then, once the high events were claimed, a
> SEPARATE normal-reminder delivery in a later call. A first fix attempt still preserved the
> two-interrupt failure whenever the normal reminder was due BEFORE the sibling high event settled —
> it fired standalone immediately, and the high batch (and its own coalescing) only arrived on a
> LATER call once it settled. This section describes the corrected behavior: the normal reminder is
> **withheld** whenever ANY high-urgency work is genuinely pending (settled or not), and only ever
> fires standalone once no high-urgency work is pending at all.

When a settled high-urgency batch (§9.1) is due **and** an independent normal-urgency reminder (§9.2) is
simultaneously due in the SAME `claimDelivery`/`reserveDelivery` decision, the runtime **MUST**
fold both into ONE `DeliveryClaim` rather than returning the high batch and deferring the normal
reminder to a later call:

- The claim's `events` array is unchanged from a pure high-urgency delivery — it still carries only
  the settled high-urgency `DeliveryEventSummary` entries (§9.1). A normal reminder never gains
  per-event detail from being coalesced; it stays a generic prompt, exactly as it would render on
  its own (§9.2).
- The claim's `message` is the high-urgency summary (`summarizeEvents(...)`) followed by the normal
  reminder text on its own line (`COALESCED_NORMAL_SUFFIX`, the transport-neutral `reminderMessage()`
  body of §9.2 — no product prefix, no CLI/tool verb).
- The claim carries a separate, optional `coalescedReminder: string` field, set to the SAME
  `reminderMessage()` body, whenever (and only whenever) a due normal reminder was folded in.
  **This field exists because neither `events` nor `message` is, on its own, enough for a
  length-bounded (events-rendering) transport to notice the coalesced reminder**: the hook-deliver
  and channel transports render `events` as concrete per-event blocks and never consult `message`
  once `events` is non-empty (§5.1, §5.5, §6). Before `coalescedReminder` existed, `claimDelivery`
  claimed the coalesced normal rows alongside the surfaced high events, but neither bounded
  transport rendered them anywhere — a claimed-but-unrendered violation of the claimed-set-equals-
  rendered-set invariant (§5.5). Both bounded transports **MUST** render `coalescedReminder`,
  sanitized, as a footer appended AFTER the packed event block(s), **and MUST append their own
  transport-owned acknowledge action step to that footer** — exactly as the standalone reminder of
  §9.2 does (the hook transport's `agentmonitors events ack`, the channel transport's `agentmon_ack`
  tool; [006 §5.1.1](006-agent-integration.md#511-attribution-is-transport-owned-delivered-text-is-self-sufficient-issues-438-434)).
  The runtime's `coalescedReminder` carries only the transport-neutral body, so without this the
  coalesced reminder would be self-insufficient (a "changes are pending" line with no way to act),
  the exact trap §9.2's self-sufficiency contract exists to prevent. See §5.1 and §6 for the exact
  rendering and cap-sizing contract. A transport that renders `message` directly instead of `events`
  (e.g. `hook claim --format text`) needs no separate handling — the reminder is already part of
  `message` there.
- The claim's top-level `urgency` **MUST** remain `'high'` — the most urgent band present in the
  batch. Coalescing **MUST NOT** downgrade the reported urgency because a lower-urgency reminder
  rode along, and **MUST NOT** escalate the normal reminder's own semantics (its events are not
  surfaced as high-urgency `DeliveryEventSummary` entries, and its own `urgency` field, where it
  appears at all, is never rewritten). This composes with issue #451's snapshot-at-materialization
  contract: coalescing decides only WHEN two already-materialized bands are delivered together,
  never re-derives an event's own urgency or body.
- Both the surfaced high-urgency events and the coalesced normal-urgency events are marked claimed
  in the SAME `applyDelivery` call, so a subsequent `claimDelivery` call does not re-deliver the
  normal reminder as a second interrupt for the same action.
- **A normal reminder that is otherwise fully due MUST NOT fire standalone while ANY high-urgency
  event is pending (unclaimed) but not yet settled.** Firing it standalone here would preempt this
  turn, and the high batch (with its own coalescing) would only surface on a LATER
  `turn-interruptible` call once it settles — reproducing the exact two-interrupt failure this
  section exists to fix, just shifted from (high-then-normal) to (normal-then-high). The reminder is
  instead withheld until there is no pending high-urgency work at all; once the pending high event
  settles, it is folded into that SAME delivery per the bullets above.
- The fresh-pending-batch reminder policy (§9.2) applies
  and still gates whether a normal reminder is due at all; this section only changes WHERE (and, per
  the bullet above, WHEN) a due normal reminder is delivered.
- A length-bounded transport sizing how many whole high-urgency event blocks fit under its cap
  **MUST** also account for a pending coalesced reminder — its own doc comment/API
  (`previewCoalescedReminder`/`previewCoalescedReminderClient`) exists precisely so sizing can
  reserve room for it BEFORE packing event blocks, not just after (see §5.1/§5.5).
- **Scope note:** this coalescing is specific to `turn-interruptible` (high + normal). Low-urgency
  reminders fire at the separate `turn-idle` lifecycle (§9.3) and are not folded in — a lifecycle
  boundary, not a settle-window artifact, separates them, so there is no equivalent "same call"
  moment to coalesce across. Two monitors that both materialize `high`-urgency events for the
  session are already coalesced by §9.1 (`settledHigh` pools ALL pending high events for the
  session regardless of which monitor produced them) — this section closes the remaining gap: high
  coalescing WITH a concurrently-due normal reminder.
- `hook deliver --debug`'s diagnosis (§10.7-adjacent `diagnoseHookDelivery`, issue #334) mirrors this
  precedence: it reports a `settle-window`-reasoned hold on the `normal` band when a fully-due
  reminder is being withheld by a concurrent unsettled high-urgency event, and independently still
  reports `no-new-work` only when no fresh work remains, and `reserved-in-flight`
  while a same-band reservation is active. Older claims do not withhold a fresh reminder.
  The actual claim is session-wide. If work from another workspace is the only blocker for a
  local reminder, hook debug omits that hold.

Verified: `libs/core/src/runtime/service.ts` — `decideDelivery()`'s `turn-interruptible` branch computes `normalReminderDue` before the settled-high branch; when both are due it folds `normalPending` into the high branch's `candidates`, appends `COALESCED_NORMAL_SUFFIX` to the claim's `message`, and sets `coalescedReminder`; when a fully-due reminder exists but `highUnread.length > 0` with nothing settled, it returns no delivery (withheld) rather than firing the reminder standalone. `previewCoalescedReminder` (core) / `previewCoalescedReminderClient` (CLI) mirror the same due-check read-only for transport sizing. `diagnoseHookDelivery`'s `classifyCoalescingWithheldHold` (`hook-delivery-diagnosis.ts`) reports the withheld-by-settle-window case; `classifyReminderHold` is now evaluated unconditionally (not gated on `settledHighCount === 0`). `renderHookDelivery` (`apps/cli/src/hook-deliver-render.ts`) and `renderChannelEvent` (`apps/cli/src/channel-render.ts`) render `claim.coalescedReminder` as a cap-reserved footer after the packed event block(s). Proven by the "coalesces a due normal-urgency reminder..." / "holds a due normal-urgency reminder while a sibling high-urgency event is still inside its settle window, then coalesces both once it settles (issue #441 review finding 1)" / urgency-mixing-guard cases in `libs/core/src/runtime/service.test.ts`; the `previewCoalescedReminder` cases in `libs/core/src/runtime/hook-cap-redelivery.test.ts`; the withheld/fresh-batch-alongside-settled-high cases in `libs/core/src/runtime/diagnose-hook-delivery.test.ts` and `hook-delivery-diagnosis.test.ts`; and the reminder-footer rendering/sizing cases in `apps/cli/src/hook-deliver-render.test.ts` and `apps/cli/src/channel-render.test.ts`.

### 9.2 Normal urgency

At `turn-interruptible`, fresh pending normal-urgency events are delivered as one coalesced reminder per batch. Previously claimed-but-unacknowledged events MUST NOT block new pending work. A live same-band reservation temporarily withholds the reminder until commit, release or lease expiry; high-urgency settling still coalesces the reminder as specified in §9.1.1. The `events` array is empty in this case.

**Reminder wording contract (issues #438, #434; revised by PR #445 review, finding 2).** The runtime emits a **semantic, transport- and verb-neutral** reminder body, built by `reminderMessage()`:

```
Monitored changes are pending.
```

Two properties are **normative**:

1. **No product-name attribution.** The runtime **MUST NOT** embed a product name (e.g. `AgentMon`) in the reminder body. Attribution is a property of the delivery **surface**, and is owned by each transport ([006 §5](006-agent-integration.md)): the hook transport prepends its own label because its `additionalContext` arrives in the agent's context window unlabeled; the channel transport prepends **nothing**, because its `<channel source="agentmonitors">` tag already names the source. A product name in the body double-attributed the channel. This also keeps the core host-agnostic — per-surface phrasing lives in the adapter/transport, never in the runtime.
2. **Use runtime delivery terms.** The reminder **MUST** refer to pending events in the current session (§12).

**Self-sufficiency and the acknowledge step are transport-owned (revised by PR #445 review, finding 2).** An earlier revision of this function also embedded the concrete `agentmonitors events list`/`events ack` CLI commands directly in the shared message — but the channel transport pushes this string verbatim into its `<channel>` tag body, and a channel-connected agent acknowledges through the `agentmon_ack` MCP tool ([006 §4.3](006-agent-integration.md)), not the CLI. Baking one transport's verb into the transport-neutral message put conflicting instructions on the channel surface. Each transport now appends its **own** concrete, runnable next step — including the acknowledge step, with the recipient's real session id interpolated (the transport has it on the `DeliveryClaim`/its own render options) — on top of this shared sentence: the hook transport names `agentmonitors events list`/`events ack` directly, with an explicit `--socket <path>` ([006 §5.1.1](006-agent-integration.md#511-attribution-is-transport-owned-delivered-text-is-self-sufficient-issues-438-434)); the channel transport points at its `agentmon_ack` tool instead. Including the ack step somewhere in the delivered payload lets the recipient explicitly complete handling of the observations (issue #434) — this is a property of the **overall rendered payload**, not this shared message alone.

The same body is used for the low-urgency reminder (§9.3); urgency is carried in the claim's `urgency` field and in the transports' metadata, not in the prose.

Pending includes claims whose TTL has elapsed (§7.1); before that boundary, an older claim
remains quiet at ordinary delivery points.

**Fresh work is independent of acknowledgment of older work (current).** Delivering a reminder
claims only its pending batch (`firstNotifiedAt` is set), never acknowledges it. With no newly
pending work, repeated claims return `null`; old work remains unread and queryable until explicitly
acknowledged. If event A was claimed and event B arrives, B MUST produce a new reminder at the next
eligible lifecycle without requiring acknowledgment of A. This applies across monitors and after a
mixed-band recap. It deliberately replaces the former `pending === unread` band-wide suppression.

A live same-band reservation still holds the next reminder, preventing simultaneous generic reminders
from competing transports. That hold ends on commit, release or expiry; the committed older batch
then remains unread but cannot block the next pending batch. The runtime MUST NOT auto-acknowledge,
reset live claims, or re-claim old rows before their TTL to obtain forward progress.

**Diagnostics.** `no-new-work` means no fresh pending work remains. `reserved-in-flight` means
a same-band lease is the temporary blocker, even when older claimed rows coexist; it MUST NOT
recommend acknowledgment as a remedy. Fresh pending work with no lease produces neither finding.
`coalesced-until-ack` remains a legacy wire value for compatibility with older daemon responses,
but current decisions never emit it. Concurrent high settling still reports `settle-window`.

**Acknowledgment remains explicit and handled-item scoped.** A reminder tells the recipient to inspect
unread events and acknowledge handled work; it does not identify every item that was handled. The
existing transport-owned action steps remain in force. Older unread claims are included in unread
queries and counts; a new reminder does not erase them or certify their completion.

**A reminder is never delivered for a session with no unread rows.** A reminder's count is the session's
unread total at decide time, and the decision builds a reminder only when its pending batch is
non-empty. Pending rows are a subset of unread rows under identical suppression filters, so a freshly
decided reminder always reports at least one unread row. That stays true through the reserve → push →
commit window because a session-wide acknowledgement (no explicit event ids) skips every row an
outstanding reservation holds (§7). The skipped rows remain unread, and a released reservation makes
them deliverable again. Two windows are accepted: a scoped acknowledgement that names every reserved
row between reservation and push, which is an explicit choice by the caller and is not lease-filtered;
and a host that shows a notification it queued before the agent acknowledged the rows, which the
daemon cannot recall once pushed.

Verified: `libs/core/src/runtime/delivery-reservations.test.ts` pins the session-wide acknowledgement
skip, the hook claim → acknowledge → next-claim case and the release path (issue #473).

Verified: `libs/core/src/runtime/reminder-progress.test.ts` covers new batches through direct hook
claims and channel reserve/commit, per-session isolation, lease commit/release/expiry, and high settle
coalescing. `reminder-diagnosis.test.ts`, `hook-delivery-diagnosis.test.ts` and
`diagnose-hook-delivery.test.ts` cover truthful holds. `apps/cli/src/delivery-text.integration.test.ts`
checks rendering of fresh normal/low batches through both transport renderers.

### 9.3 Low urgency

At `turn-idle`, fresh pending low-urgency events are delivered as one coalesced reminder per batch.
The normal-band pending/claimed/lease rules of §9.2 apply identically. Old claimed-but-unacknowledged
low events MUST NOT block a fresh low batch. The `events` array is empty; the reminder body is the
same transport-neutral `reminderMessage()`. No low event is promoted to the normal lifecycle.

Verified: `libs/core/src/runtime/reminder-progress.test.ts` runs the same forward-progress, isolation
and reservation scenarios for `low` at `turn-idle` and `normal` at `turn-interruptible`.

### 9.4 Recap

At `post-compact`, if unread monitor events or eligible posts remain, the runtime **MUST** emit a recap payload that:

- includes a summary of up to 10 recap candidates (`MAX_RECAP_EVENTS = 10`)
- appends two commands: one for full session history and one for unread details
- updates `lastRecapAt` on the session record

The `DeliveryClaim` in this case has `mode: 'recap'`. Eligible posts fill the first slots in
oldest-first order. The newest unread monitor events fill remaining slots after per-recipient
collapse. Each `DeliveryEventSummary` includes `body`, which contains the monitor instructions or
post text (see §9.1). Claiming a delivery **MUST** mark its underlying session-event rows as
claimed (`firstNotifiedAt` set). Claiming **MUST NOT** acknowledge them (`acknowledgedAt` remains
null) (BP2). Bounded hook recaps consume only the post offers represented in the rendered context
(006 §5.5).

Verified: `libs/core/src/runtime/service.ts` selects the `post-compact` claim.
`store.markClaimed()` records claim metadata, starts a monitor cycle when needed (§7.1), and
advances the post schedule (§7.2) while leaving acknowledgement state intact. The mixed recap regression in
`libs/core/src/runtime/claim-ttl.test.ts` covers independent post deadlines and monitor claim expiry
with a monotonic cursor. The compiled recap regressions in
`apps/cli/src/commands/post.integration.test.ts` exercise both limits.

### 9.5 A delivered event that is not its object's latest (_current_)

A `high` event is delivered once it settles even when a later event exists for the same object: a
later routine change must not hide an escalation. On its own that delivery reads as the current
state, so an agent could be told `File deleted` about a file that is back (issue #883).

Every event in a claim's `events`, for every lifecycle and in the settled-high preview, **MUST** carry
`newerEvent` when the session has a later event for the same `(monitorId, objectKey, workspacePath)`.
It names the newest such event: its `eventId`, and its `summary` (or title) as one line of at most 200
UTF-16 code units. "Later" is the stable event order: `createdAt`, then materialization order. The
newer event counts whatever its urgency and whether it is pending, claimed or acknowledged. An event
the recipient's Interpret gate suppressed (§1.1.8) does not count. An event that
is its object's latest carries no `newerEvent`. Neither does an event stored without an object key, or
under its monitor's own id, which is what the runtime stores when a source gives no `objectKey`: such
events may be about unrelated things.

The field is a pointer, not a delivery. The newer event **MUST** keep its own urgency and delivery
state and is delivered at its own lifecycle point. Selection, claims, cursors and diffs are unchanged.
The claim's `message` names the newer event beside the older one. A transport that renders `events`
**MUST** render the note with its event ([006 §4.2.1](./006-agent-integration.md)). The number of
statements a preview runs still does not grow with the backlog.

For example, a `normal..high` file monitor sees `notes.md` deleted, then recreated three seconds
later. After the settle window the agent receives the deletion with
`Not the latest: a newer change to the same object is recorded: File created: notes.md`, and the
creation arrives in the next normal reminder.

Verified: `libs/core/src/runtime/newer-event-note.test.ts` covers both baseline strategies, already
acknowledged and Interpret-suppressed newer events, equal times, other objects, monitors and
sessions, sessions without a workspace, sources without object keys, and bounding.
`apps/cli/src/delivery-event-render.test.ts` covers the rendered line.

## 10. Daemon and IPC

The CLI exposes two operational modes for the runtime:

### 10.1 `daemon once` — single tick

`agentmonitors daemon once [monitorsDir]` creates a local `AgentMonitorRuntime` in-process and calls `runtime.tick()` once without starting a socket server. It does not go through the daemon IPC socket. `file-fingerprint` observations run in the same killable child as under `daemon run` ([008 §3.4](./008-reliability-process-hygiene.md)), so a glob that matches the open database cannot release its locks (§3.1). Verified: `apps/cli/src/commands/daemon-once-database-lock.integration.test.ts`.

In `text` format the command prints `Evaluated N monitor(s), emitted M event(s).`. When the tick has one or more errored observations (§2.5), the trailing period is replaced by `, K errored:` followed by one indented `  <monitorId>: <message>` line per errored monitor — so a broken source is visible without any verbose flag. When `K` is zero the output is unchanged (the genuine no-change case stays clean — the command must not "cry wolf"). In `json` format the full `RuntimeTickResult`, including `erroredObservations`, is printed verbatim.

_Current:_ `daemon once --force` passes `{ force: true }` to `runtime.tick()` (`RuntimeTickOptions`, issue #801). A forced tick treats every monitor's cadence (§2.1) as due — an interval that has not elapsed and a cron window that has not opened are both ignored — and releases each evaluated monitor's held debounce batch (§4.1), including observations the same tick adds or a retained poll result it resumes, instead of holding it until `dueAt`; a watched monitor's held batch is released by the same tick's deadline check. It changes nothing else: the acquisition is still reserved and recorded, so the next unforced tick waits a full interval from the forced one (for cron cadence, the current minute's window counts as consumed); a source dispatch still in flight in another process is not overlapped, and that monitor is reported as skipped with its held batch left to its own deadline; rollup windows (§4.4) and throttle suppression keep their own timing; and held work is not released for a monitor whose config is rejected or whose observe() fails. `daemon run` never forces.

Verified: `apps/cli/src/runtime-client.ts` — `daemonTickClient()`: constructs a `createRuntime()` directly and calls `runtime.tick()`; `apps/cli/src/commands/daemon.ts` — `once` subcommand; `apps/cli/src/tick-summary.ts` — `appendErroredLines()`; `apps/cli/src/commands/cli.integration.test.ts` — `describe('daemon once error visibility (issue #117)')`.

### 10.2 `daemon run` — continuous loop + Unix socket server

`agentmonitors daemon run [monitorsDir]` runs the full daemon mode:

1. Creates a local `AgentMonitorRuntime`
2. Starts a Unix domain socket server via `createDaemonServer()` — the socket, its directory, and the startup-lock directory are owner-only ([§3.1](#31-local-data-permission-model--the-local-trust-boundary-current))
3. Enters a `while (!stopping)` tick loop, calling `runtime.tick()` on each iteration
4. Sleeps for `--poll-ms` milliseconds (default `30000`) between ticks using a cancellable timer. The
   sleep starts when the tick ends, or after a grace period if a slow source keeps the tick open. The
   grace period equals the poll interval, but is at least 1 second and at most 5 seconds. The open tick
   finishes on its own and is logged then. At the default interval, ticks start at most about 35 seconds
   apart, so a cron minute is not missed. Shutdown cancels open source calls and waits for open ticks.
   Verified by `apps/cli/src/commands/daemon.test.ts`
5. Handles `SIGINT` and `SIGTERM` to stop cleanly
6. Refuses to start if the socket is already in use (another daemon is running)

**Socket ownership and shutdown (_current_, issue #871).** A stopping daemon removes its socket once,
in the same step that closes the server, and only while the path still names the file it bound
(device and inode). It never unlinks the path again, so a successor that binds while the old
process finishes its last tick keeps its socket. Because Node unlinks the path it bound when a server
closes, whatever is there by then, the daemon binds a short temporary name in the socket's directory
and renames it to the socket path, under the startup lock. An IPC `stop` closes the server at once; a
signal closes it when the run loop ends. From that step, connections have 1 second to receive
replies in flight (the reply to `stop` included) and are then destroyed, so a silent client cannot
keep the process alive. A request still unanswered at that point ends without a reply, but it runs to
completion: the daemon closes its database only after every admitted request has settled. Verified by
`apps/cli/src/commands/daemon-socket-ownership.integration.test.ts` and the socket-ownership cases
in `apps/cli/src/daemon-ipc.test.ts`. A socket value that reads as a non-negative number is a TCP
port to Node, not a file: the daemon listens on the port, on loopback (127.0.0.1) only because a port has
no owner-only mode and the IPC has no authentication, and creates, renames and removes no file
of that name.

**Tick logging:** after each tick the loop logs a line when the tick emitted events **or** had one or more errored observations (§2.5); a clean no-change tick logs nothing. The line is `Emitted M event(s) from N monitor(s).`, and when errored it becomes `Emitted M event(s) from N monitor(s), K errored:` followed by one indented `  <monitorId>: <message>` line per errored monitor — the same surfacing as `daemon once` so a broken source is never hidden behind a silent loop.

**Idle reaping:** after each tick the daemon counts sessions with `status === 'active'` in its
workspace. The first check with zero active sessions and no attached channel starts the idle
interval. The daemon stops cleanly once the idle interval and any channel protection deadline
have elapsed. `--reap-after-ms` configures the idle interval (default `300000`; `0` disables idle
reaping). This is the primary self-termination mechanism for daemons booted by `session start`.
A headless session stays `active`, and so keeps the daemon up, while its consumer keeps reading its
events (§6.2); once the reads stop, the session goes dormant and the daemon reaps as usual.

**Exit logging (issue #808):** the first stop request logs
`AgentMon daemon stopping at <ISO time>: <reason>.` and the daemon logs
`AgentMon daemon stopped at <ISO time>: <reason>.` once its server has closed, so a requested or
reaped stop always says why. A `SIGKILL`, a crash or a failed bind still ends the log without one.
The reason names an idle reap (with the minimum idle window that applied, the `--reap-after-ms`
value and that dormant sessions do not count), `SIGINT`, `SIGTERM`, or an IPC stop request. Verified
by the `runLoop — exit reasons are logged (issue #808)` cases in `apps/cli/src/commands/daemon.test.ts`
and `describeIdleReap` in `apps/cli/src/reap-decision.test.ts`.

**A live channel-transport heartbeat counts as activity (issue #435 Option A).** A channel server (`agentmonitors channel serve`, [006 §12](./006-agent-integration.md)) is the push surface for an **idle** agent — it delivers monitor events into a session that is no longer prompting, and so fires no hooks. Without this exemption those two contracts compose to "push works only while the session is active enough not to need it": the idle session goes dormant, the active-session count reaches zero, the daemon reaps ~`reap-after-ms` later, monitors stop ticking, and the channel is permanently silent exactly when it is needed (issue #435). So the reaper additionally treats a workspace as active — resetting the idle clock, exactly as an open session does — whenever a **non-stale** `channel` heartbeat exists for it. Precisely:

- A matching channel heartbeat counts as activity for its declared TTL, capped at 90 seconds.
  First observation of a potentially live writer and each observed refresh grant the capped TTL
  and 40 seconds of grace on the daemon's elapsed-time clock. For a first observation from a
  writer known to have exited, only the wall-clock lease time and grace still remaining apply.
  An unchanged record keeps its deadline across scans. A shorter replacement or a removed
  record leaves any outstanding protection in force, and an absent record no longer resets the
  idle interval. See [006 §12.8](./006-agent-integration.md#128-the-lease-keeps-the-daemon-alive-for-an-idle-channel-attached-session-issue-435-option-a).
- Only the **`channel`** transport qualifies. The `hook` transport is short-lived and self-healing (a fresh process per prompt) and carries a 24h "wired-up" TTL; letting it suppress reaping would keep the daemon alive for a day after a session ended. A `hook` heartbeat therefore never exempts.
- The heartbeat must match the daemon's `workspacePath` and, when the record contains an absolute
  socket path, its `socketPath`. A channel still running an older build can report a relative
  socket without its working directory. In that case the reaper accepts the workspace match.
- A channel-only exemption **never sets** the reaper's `hasSeenSession` flag — only an actually-open session does. `hasSeenSession` specifically gates the boot-grace window (`max(reapAfterMs, bootGraceMs)`); a channel can attach before any session has registered, and if it detaches cleanly before one ever does, the boot-grace window must still apply on the next reap check rather than falling through to the shorter post-session `reapAfterMs`.
- The reaper reads the registry whenever reaping is enabled, including while sessions are active, to retain observed channel evidence for the subsequent idle period. It skips the scan when reaping is disabled (`--reap-after-ms 0`). The pure `shouldReap` decision ([`apps/cli/src/reap-decision.ts`](../../apps/cli/src/reap-decision.ts)) receives both attachment and the protection deadline. `apps/cli/src/commands/daemon-reaper-lease.integration.test.ts` covers the daemon lifetime behavior.

**Default workspace (_current_, issue #903):** a manual command with no explicit workspace finds it
from the current directory as [005 §1](./005-cli-reference.md#default-workspace-_current_-issue-903)
states. The `status` reply carries the `workspacePath` the daemon observes for.

**Per-workspace isolation:** socket and db paths are derived from the workspace path via `workspacePaths()` in `apps/cli/src/workspace-paths.ts`, which hashes `resolve(workspacePath)` (SHA-256, first 16 hex chars) under `<dataRoot>/agentmonitors/workspaces/<hash>/`, where `<dataRoot>` is `XDG_DATA_HOME` when set and not empty, else `~/.local/share` (_current_, issue #872: the XDG Base Directory specification treats an empty value as unset). Two sessions in the same repo share one daemon; two distinct repos get isolated daemons. This applies **regardless of how the daemon was started**: both `session start`'s lazy boot and a _directly_-invoked `agentmonitors daemon run`/`daemon once` — with no `--socket`/`AGENTMONITORS_DB`/`AGENTMONITORS_SOCKET` overrides — resolve to the same per-workspace paths for an enabled workspace (`resolveWorkspaceDbPath()` in `apps/cli/src/workspace-db-path.ts`, and the equivalent socket fallback in `resolveManualDaemonSocketPath()`). Prior to issue #335, only the lazy-boot path applied this convention; a directly-invoked `daemon run` (the Getting Started guide's own documented usage) silently bound to the bare global default instead, so `doctor` — which always assumed the per-workspace convention — read an empty, unrelated database and disagreed with `session list`/`daemon status` about whether a lead session existed, despite all three describing the exact same live daemon.

**Lazy boot and recovery (_current_, issue #536):** `session start` and the delivery hooks share one
**start-or-join** path, keyed on the socket path the resolver returns (§10.3). A hook enters it only
after its single ping found no compatible daemon (§10.4); with a daemon answering, a hook does no
recovery work at all — no record reads, process lookups or extra probes. Start-or-join follows the
start-attempt rules of [§10.8](#108-one-daemon-per-user-target), applied per endpoint until the
per-user socket lands (only the key then changes):

1. If something accepts connections at the socket but did not answer the ping, ping once more (a
   daemon another hook just started accepts before it answers; the result is then ready). If it
   still does not answer, do not spawn; the result is **uncertain**.
2. If the start-attempt record is in backoff, do not spawn or wait; the result is **backoff**. A
   launched starter (step 5) makes this check only under the lock.
3. Take the spawn lock `<socket>.spawn.lock.d` (owner PID and start identity, [008 §5](./008-reliability-process-hygiene.md);
   stale when its owner is gone or after 30 s). A hook that finds it held waits up to 2 seconds for
   the socket and never spawns; the result is ready or **pending**.
4. Under the lock, ping once more, then spawn one detached `daemon run` and wait up to 8 seconds.
   The record gains `started`, `failed` (the child exited first; result **failed**, naming the exit
   code or signal) or `timed-out` (result **uncertain**).
   **Contention is not a failure.** If the child exits and a daemon answers (another starter's, or a
   manual `daemon run --detach` that bound first) or is still binding the socket, the starter records
   no attempt and reports ready or **uncertain**. A daemon that answers is the starter's own only if
   it reports the spawned child's pid; one that reports another pid, or none, is not.
5. A host that cannot wait out a start (Codex) hands it to a detached child. Under the spawn lock the
   hook first records a **launch** (`launch: {at, pid, id}` in the record) and releases the lock; a
   hook that finds the lock held, or a launch younger than 8 seconds, reports **pending** and
   launches nothing. A starter that reaches the lock clears the launch. A launch still present after
   8 seconds, or dated in the future (the clock stepped back), has expired: the next hook records it
   as a `timed-out` attempt naming its `launchId`, so repeated stalled launches back off and then
   report **backoff**, which the hook surfaces as the outage notice.
   The child gets its launch id in `AGENTMONITORS_START_LAUNCH_ID`. A child that arrives late was
   slow, not failed: under the lock it removes the `timed-out` attempt for its own launch before it
   checks the backoff. If another holds the lock, the child waits up to 30 seconds for the daemon or
   the lock.

**A serving daemon ends the run.** When start-or-join confirms a daemon it did not record a start
of, or a launched child finds one already serving, the latest failure is marked `served`, the
consecutive count restarts after it, and any outstanding launch is cleared. This is skipped while
another holds the lock, whose holder records its own outcome. Waiters write nothing. A hook whose own
ping succeeds does no recovery work, so a daemon started by hand is noticed only here.

The record is `<socket>.starts.json` (owner-only, written with write-then-rename by the spawn-lock
holder only): schema version 1, the 10 most recent attempts with time, starter PID, CLI version,
origin and outcome. After `n` consecutive `failed` or `timed-out` attempts, hooks do not spawn until
`min(5 s × 2^(n−1), 10 min)` after the latest one. That deadline is stored with the attempt
(`nextAttemptAt`), so it is read, not recomputed, and a deadline in the past ends the backoff. An end
more than 10 minutes ahead, as after a clock step back, is capped at 10 minutes from now and the
capped end is stored (by the spawn-lock holder), so every later hook sees one fixed end. The lock and
record are keyed by the socket's directory resolved through symlinks, so every data root or path alias
reaching one endpoint shares one history. An older CLI does not resolve symlinks, so beside a newer
one it can use a separate lock and record; daemon bind admission still allows only one to serve. A
`started` attempt resets the count. The **backoff** message carries the command that restarts the
daemon now (`AGENTMONITORS_DB=… agentmonitors daemon run --detach …`), which ignores the backoff.
Manual commands (`daemon run`, the #805
in-process fallbacks) neither read nor write the record. The record does not yet hold a daemon log
tail; `doctor` and `daemon status` do not yet show it (target, §10.8).

**Outage notices (_current_).** A delivery hook that cannot restore delivery tells the agent why
through `additionalContext`, **once per outage and session**, not on every hook. Each hook is a
fresh process, so the marker is `<socket>.noticed.json` (owner-only, schema version 1, a map from
host session id to outage identity). For the persistent states, a refusal or an incompatible
daemon, the identity is the exact notice, so a different protocol or refusal is announced again;
for `pending`, `backoff`, `failed` and `uncertain` it is the state, so a change of state is
announced and a repeat is not. A hook that finds the marker current stays silent on stdout (stderr
keeps the line). The session's marker is removed when the daemon answers that session's hook again
(compatible ping, or a restored start), so the next outage is announced afresh.

**Known limit (_current_).** A `SessionEnd` hook never writes to a daemon on another protocol
version (§10.4), so an end that arrives while an incompatible daemon is still running is dropped.
The session stays active until the inactivity reap (§6.2) makes it dormant. Recording the end for a
later compatible daemon would need a version-safe pending-end store; that is not built.

`session start` starts the workspace's configured endpoint, as before, then opens the session with
its registration time (§6.1), and for Claude Code then waits, within a bound, for first baselines
(§2.10). A delivery hook (`hook deliver`) restarts a daemon **only** for a
workspace on its derived default socket and database with no `--socket`, `AGENTMONITORS_SOCKET` or
`AGENTMONITORS_DB` override; the replacement reuses the database, so unread events and source state
survive. If the session row is missing after a restart (its SessionStart could not register), the
hook attaches it as a resume — an open without a registration time, which never reopens an ended
session. A Codex hook cannot wait inside its host deadline, so it hands the start to a detached
`hook deliver --host codex` (or `hook session-start` registration) child and reports **pending**.

A start's detached child is unref'd, so the hook process can exit while the daemon keeps running. The
coordination file `.claude/agentmonitors.local.md` holds `enabled`, `socket`, `db`, and
`reap-after-ms` fields so sibling hooks can locate the per-workspace daemon without re-deriving paths.

**Atomic replacement (_current_, issue #874):** concurrent hooks read this file, so a writer replaces
it by renaming a complete owner-only (`0600`) temporary file from the same directory over it, and
removes the temporary file if that fails. The new file keeps the old one's owner and group. Where
that is not possible, because the rename fails with `EACCES`, `EPERM`, `EROFS` or `EBUSY` (such as a
read-only directory holding a writable file) or the owner cannot be set, the writer rewrites the
existing file in place, and a concurrent reader can then see it partly written. A symlinked file
stays a symlink: the writer replaces the file it points to, resolving a relative link from the
directory that really holds it. A write that would not change the content leaves the file unwritten.
If the file cannot be written at all, `session start` reports it on stderr and still registers the
session.

**Copied workspaces (_current_, issue #875):** when the persisted `socket` or `db` is the default
derived from the workspace path (the socket either as spelled or as its §10.3 replacement), the
writer also records `workspace: <absolute workspace path>`. When `workspace` names a different
directory (compared by filesystem identity, so a symlinked spelling is the same directory), every
reader judges the two values separately: it ignores each one that is derived for that workspace and
keeps each one that is not. A copied or moved workspace therefore derives its own paths, and
hand-written `socket`/`db` values stay in force, also when the other value is derived. A file without
the field, as earlier versions wrote it, is trusted; the next `session start` in the original
directory adds it. A copy made from such a file cannot be told apart and keeps the original's paths
until the copy's `socket:` and `db:` lines, or the file, are removed and monitoring is enabled again.

Verified: `apps/cli/src/daemon-start.ts` (`startOrJoinDaemon`, `startBackoff`,
`resolveStartTarget`), `apps/cli/src/hook-recovery.ts`; proven by `apps/cli/src/daemon-start.test.ts`,
`apps/cli/src/hook-reachable-no-recovery.test.ts` and
`apps/cli/src/commands/delivery-liveness.integration.test.ts`. What the agent is told for each
outcome is in [006 §5.2](./006-agent-integration.md#52-behavior).

If the persisted `reap-after-ms` is outside the CLI's accepted integer range, lazy boot omits it and uses the daemon default. The session-start diagnostic names the omitted setting and value; the persisted setting is left unchanged.

**Quick-exit when not enabled:** if `.claude/agentmonitors.local.md` is absent or has `enabled` unset/`false`, `session start` returns without opening a session or spawning a daemon — except it is not silent when the project already has monitor definitions sitting unwatched: see the "Monitors-found-but-disabled advisory" bullet in [006 §5.6](./006-agent-integration.md) for the one-line `additionalContext` advisory that case emits (issue #269). A project with no monitor definitions at all stays fully silent, unchanged.

Verified: `apps/cli/src/commands/daemon.ts` — `runLoop()` (socket, signals and exit reason) over `apps/cli/src/workspace-host.ts` — `WorkspaceHost` (watchers, ticks and idle check); `run`/`once` subcommands (both now resolve db/socket via the shared per-workspace helpers, issue #335); `apps/cli/src/detached-spawn.ts` — `spawnDetachedDaemon()`; `apps/cli/src/workspace-paths.ts` — `workspacePaths()`; `apps/cli/src/workspace-db-path.ts` — `resolveWorkspaceDbPath()`; `apps/cli/src/manual-daemon.ts` — `resolveManualDaemonSocketPath()`; `apps/cli/src/local-state.ts` — `readLocalState()`/`writeLocalState()`.

### 10.3 Socket path resolution

The socket path is resolved by `resolveSocketPath()`. Priority order:

1. Caller-supplied `overridePath`
2. `AGENTMONITORS_SOCKET` environment variable
3. `<dbDir>/agentmonitors.sock` (where `<dbDir>` is the directory containing the SQLite file, or `~/.local/share/agentmonitors` for `:memory:` databases)

If the resolved path exceeds 100 bytes (_current_, issue #872: the Unix socket path limit is in bytes, so a non-ASCII path reaches it in fewer characters), the path is hashed (SHA-256, first 16 hex chars) and placed at `/tmp/agentmonitors-<uid>/agentmonitors-<hash>.sock` — inside an **owner-only (`0700`) per-uid directory**, not directly under the shared, world-writable `/tmp` (issue #292; the pre-#292 fallback wrote a predictable `/tmp/agentmonitors-<hash>.sock` any local user could connect to). The per-uid directory is created with an atomic owner-only `mkdir` and, if it already exists, is refused unless it is a real (non-symlink) directory owned by the current user, so the daemon fails closed rather than binding inside a directory another user could have planted. The base is `/tmp` (not the platform temp root) deliberately: on macOS the per-user temp root (`/var/folders/…/T`) would push the substituted socket back over the 100-byte limit — privacy comes from the owner-only per-uid subdirectory, not the shared base ([§3.1](#31-local-data-permission-model--the-local-trust-boundary-current)).

Releases up to 0.8.0 bound the shared `/tmp/agentmonitors-<hash>.sock` instead. The CLI no longer probes for a daemon there, so stop any daemon from those releases before upgrading, or afterwards with `agentmonitors daemon stop --socket /tmp/agentmonitors-<hash>.sock`. A workspace whose `.claude/agentmonitors.local.md` records that path in `socket` keeps using it until the entry is removed.

Earlier releases counted characters, so a daemon they bound at a path of 100 characters or fewer but
over 100 bytes is not found after an upgrade. Stop it before upgrading.

**Explicit `--socket` substitution is announced (issue #337).** When `overridePath` came from a
literal `--socket` flag the caller typed (not `AGENTMONITORS_SOCKET`, not a
`.claude/agentmonitors.local.md`-derived value, and not the computed default) and that path exceeds
the limit, the CLI prints one line to stderr naming the requested path, the limit it exceeded, and
the substituted path before falling back to the hash — e.g. `daemon run --socket <144-char path>`
still binds and reports the hashed path on stdout (§10.2's startup line is unchanged), but stderr now
says so instead of substituting silently. Env-derived, local-state-derived, and default-derived
candidates continue to hash silently, as before — they were never a value the caller typed on this
invocation, so there is nothing to warn about a mismatch against.

**Stale-daemon risk on the hash fallback (documented, not yet enforced).** Consistent hashing means
repeated invocations with the _same_ over-limit candidate keep resolving to the same substituted
socket, so same-argument commands still find "their" daemon. But the substituted path depends only on
the candidate string, not on which workspace is asking: if a _different_ over-limit candidate happens
to resolve to the same derived path — either a genuine hash collision (SHA-256 truncated to 16 hex
chars; astronomically unlikely) or, far more plausibly, the _same_ shared/templated `--socket`
value reused across otherwise-unrelated workspaces (same input, same hash — not a collision). If a
stale daemon from an earlier, unrelated invocation of the same over-limit candidate is still listening on
`/tmp/agentmonitors-<uid>/agentmonitors-<hash>.sock`, a caller can silently talk to the wrong daemon. The daemon IPC does
not currently expose a single "this daemon's workspace" identity to check against — `session.list` is
scoped per-session (`AgentSessionRecord.workspacePath`), and a daemon using the global default DB is
explicitly allowed to serve sessions for multiple workspaces at once (§10.2), so "the reachable
daemon's workspace differs from mine" cannot be decided from one scalar without breaking that
multi-workspace case. Until a per-daemon workspace handshake exists, callers relying on an explicit
over-limit `--socket` should treat the substituted path as workspace-identified only by the exact
candidate string, not by the workspace it was invoked from.

Verified: `apps/cli/src/daemon-ipc.ts` — `resolveSocketPath()`, `ResolveSocketPathOptions`.

**Enabling under a running daemon (_current_, issue #857):** a daemon started before its workspace
was enabled listens on the global socket, which the enabled workspace's commands no longer resolve
to. The `status` reply names the observed workspace, and `init`, `daemon run`, `daemon status` and
`daemon stop` report a live global-socket daemon for this workspace with the command that stops it.
Nothing is stopped or migrated automatically. An `AGENTMONITORS_SOCKET` override skips the check.
A daemon from a release without `workspacePath` in its reply is not matched.

The `status` reply also names the database the daemon opened (`dbPath`). When the pre-enable daemon
has the database a new `daemon run` would open (`AGENTMONITORS_DB` set, no `AGENTMONITORS_SOCKET`),
`daemon run` **MUST** refuse with exit 1: two daemons would tick one database. When the two databases
differ, which is the usual case, `daemon run` warns and starts. **Both daemons then run the
workspace's monitors, so `command-poll` commands execute twice** until the old daemon is stopped or
idle-reaps. A session hook's daemon boot sets `AGENTMONITORS_SOCKET` and so skips this check; it
opens the per-workspace database. The check's IPC requests time out after 500ms each.

### 10.4 IPC wire protocol

Each request/response is a single newline-delimited JSON object. A connection
admits **one request** and then closes after `{ id, result? }` or `{ id, error, code? }`.
Additional frames cannot dispatch while the first request is in flight.

Before JSON parsing, the first frame MUST be at most **1,048,576 bytes**, excluding
its newline. The server counts raw bytes across chunks, including split UTF-8
characters, and rejects an oversized frame even when no newline arrives. Retained
frame storage is bounded independently of fragment count; trailing frames are not
retained. Exact byte limits are accepted.

Before envelope or method schema validation, every decoded array and record
(including unknown fields) MUST have at most **1,000** elements or own keys.
The complete request MUST contain at most **10,000 values**, counting the root,
containers, and scalar values once each, and have depth at most **32**, with the
root at depth zero. Iterative admission checks prevent schema traversal or runtime
mutation on rejection. These budgets support bulk control operations while
bounding validation work; they do not apply to response payloads or the MCP transport.

The decoded traversal MUST avoid copying container values into intermediate
collections after counting their widths. Admission responses correlate only an
own string `id` from the decoded envelope; inherited IDs are ignored. Raw-frame
limit diagnostics describe bytes because rejection precedes UTF-8 decoding.

Admission failures return one bounded error with `code: INPUT_LIMIT_EXCEEDED`.
Collection failures preserve a string request ID when available; byte failures use
`id: invalid` because no JSON is parsed. The daemon remains available and existing
sessions are unchanged. Ordinary malformed JSON and unsupported envelopes retain
the legacy error and unsupported-request code. Connection resets are local to the
peer and cannot terminate the daemon.

Verified: `apps/cli/src/input-limits.test.ts`,
`apps/cli/src/input-limits.integration.test.ts` (spawned daemon, two sessions,
raw sockets, exact boundaries), and `apps/cli/src/daemon-ipc.test.ts`.

**Method contracts (_current_).** Each dispatched method MUST use its entry in
`apps/cli/src/daemon-methods.ts` for server-side parameter validation and
client-side reply decoding. The CLI client derives its parameter and return types
from the method name. A request chosen from several methods MUST carry the
parameters for the selected method in the same tuple. The wire remains JSON.
For example, `session.list` row `baselineAt` and `events.list` row `createdAt`
travel as ISO strings and reach the CLI client as `Date` objects. Populated
`acquiredAt` values follow the same rule and explicit `null` stays `null`. Legacy
optional fields may be absent, and empty delivery claims remain `null`. A
legacy `hook.reserve` reply containing only `reservationId` and `claim` MUST
still decode. Hook clients no longer deliver through a daemon from an earlier
release: the protocol check below refuses it before any delivery write
(`apps/cli/src/daemon-client-compat.integration.test.ts`).

Reply decoding MUST preserve the relative wire order of retained object keys
at every level. CLI presentation applies its existing field order after
decoding. For example, a live `monitor explain` report renders event keys in
wire order and projects retry records with `lastError` after `updatedAt` in
both JSON and TOON.

Verified by the CLI's `tsc` check of `apps/cli/src/daemon-ipc.type-test.ts` and
the socket tests in `apps/cli/src/daemon-ipc.test.ts` and
`apps/cli/src/daemon-client-compat.integration.test.ts`.

**Protocol version (_current_, issue #536).** `ping` replies `{ ok: true, protocol: N }`, where `N`
is the lifecycle and delivery contract the daemon serves (`DAEMON_PROTOCOL_VERSION`, currently `1`;
a daemon from an earlier release omits it). Hook clients (`session start`, `session end`,
`hook deliver` and the Codex `hook` equivalents) make **no** lifecycle or delivery write to a daemon
whose protocol differs from their own: `session start` and `hook deliver` report it (006 §5.2) and
`session end` stays silent. This one check replaces per-request mixed-version fallbacks. Manual
commands keep their existing behavior.

### 10.5 Exposed socket commands

The daemon socket exposes the following commands from the method table:

| Method                           | Description                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ping`                           | Health check; returns `{ ok: true, protocol }` (§10.4)                                                                            |
| `status`                         | Returns `RuntimeStatus` (session counts, event count)                                                                             |
| `stop`                           | Requests graceful daemon shutdown                                                                                                 |
| `session.open`                   | Opens or resumes a session, ordered against an explicit end by `registeredAt` (§6.1); returns `AgentSessionRecord`                |
| `session.close`                  | Ends a session at `endedAt` (§6.1); returns `AgentSessionRecord`                                                                  |
| `session.list`                   | Returns all `AgentSessionRecord[]`                                                                                                |
| `scope`                          | Returns the daemon's `workspacePath` and `dbPath`; the workspace event listing checks them (005 §11.1)                            |
| `events.list`                    | Lists events, with optional filters; returns `MonitorEventRecord[]`                                                               |
| `events.ack`                     | Acknowledges events for a session                                                                                                 |
| `events.retractObject`           | Retracts explicit event IDs for a monitor and returns the number of rows removed                                                  |
| `hook.claim`                     | Claims a delivery payload for a session at a lifecycle point; returns `DeliveryClaim \| null`, or an error for an unknown session |
| `history.list`                   | Lists recent observation-history rows, optionally filtered by monitor id                                                          |
| `monitor.explain`                | Returns a read-only staged diagnosis for one monitor's current pipeline state                                                     |
| `baselines.pending`              | Monitors still without a first baseline (§2.10): `{ pending, failed }`, or `null` for another workspace                           |
| `verify.timing`                  | Returns the serving daemon's effective monitor interval and configured wake interval for workspace verification                   |
| `daemon.tick`                    | Runs one tick on the specified monitors directory                                                                                 |
| `verifyArtifacts.register`       | Registers exact ownership of a verify scratch artifact before it is created (§2.8); returns `VerifyArtifactRecord`                |
| `verifyArtifacts.requestCleanup` | The owner's cleanup request after its proof (§2.8); returns `VerifyArtifactCleanupResult`                                         |

**Event workspace filtering (_current_).** Like in-process `runtime.listEvents`,
`events.list` with a `workspacePath` string MUST return only matching rows whose
workspace path equals that string or is `NULL` (global). Omitting `workspacePath`
applies no workspace predicate. For example, if rows in workspaces A and B and a
global row all match the monitor ID and object key, a sessionless query scoped to
A returns the A row and the global row. The same query without a workspace
returns all three.

The complete dispatch table is in `apps/cli/src/daemon-methods.ts`.

**Selected delivery reservations (_current_).** `hook.previewSelected` and
`hook.reserveSelected` take the same session, lifecycle, and direct-post eligibility.
The preview returns the current claim without leasing rows. It records session activity on an
empty result when the caller supplies `touchSessionWhenIdle: true`. Both methods MUST apply the
eligibility before making the lifecycle decision. For example, an excluded direct post
does not hold a normal reminder.

An optional event ID array on `hook.reserveSelected` restricts the eligible settled-high
representatives for `turn-interruptible`, preserving runtime order and leasing only the
corresponding event groups. A stale or ineligible ID never selects a substitute high event.
For example, the requested second update may be leased while the first remains available
for a different route.

A supplied `expectedReminder` claim MUST match the recomputed claim before any lease is
taken, including when newly settled high-priority events take precedence over the reminder.
A null expectation declines all eventless claims. Omitting the field permits an ordinary
reminder when the runtime would offer one.
The real socket regressions are in `apps/cli/src/delivery-core.integration.test.ts`.

The workspace rule is implemented in `libs/core/src/runtime/store.ts` (`listEvents`)
and covered over a real socket in `apps/cli/src/daemon-ipc.test.ts`.

**Explicit-ID retraction (_current_).** `events.retractObject` MUST apply the same
event workspace predicate as `events.list` to the supplied IDs for the requested
monitor. A supplied `workspacePath` string matches rows in that workspace and
global (`NULL`) rows. Omitting `workspacePath` applies no workspace predicate.
For example, given IDs for workspace A, workspace B, and a global row for the
same monitor, a request scoped to A removes the A and global rows, returns
`{ removed: 2 }`, and leaves the B row intact.

Verified: `libs/core/src/runtime/store.ts` (`retractObjectEvents`) and the socket
regression test in `apps/cli/src/daemon-ipc.test.ts`.

**Workspace verification timing (_current_).** `verify.timing` accepts `monitorId` and
`workspacePath`. The serving daemon looks up the monitor in its own startup monitor directory
and returns its effective `intervalMs` from scheduling and its configured `pollMs`.
`intervalMs` is `null` for cron. A `null` reply means timing is unavailable for the requested
route, so `verify` uses the compatibility budget described in [005 §16](./005-cli-reference.md#budget-interval-aware).

### 10.6 CLI commands that round-trip through the socket

The `session`, `events`, and `hook` CLI subcommands call the daemon socket via the `runtime-client.ts` helpers rather than constructing a local runtime:

- `agentmonitors session open/close/list` → `session.open` / `session.close` / `session.list`
- `agentmonitors events list` / `events.ack` → `events.list` / `events.ack`
- `agentmonitors hook claim` → `hook.claim`
- `agentmonitors monitor history` → `history.list`
- `agentmonitors monitor explain` → `monitor.explain`

Verified: `apps/cli/src/runtime-client.ts` — `openSessionClient`, `closeSessionClient`, `listSessionsClient`, `listEventsClient`, `acknowledgeEventsClient`, `claimDeliveryClient` (lines 14–82); `apps/cli/src/commands/session.ts`, `hook.ts`.

### 10.7 Monitor pipeline diagnosis

`monitor.explain` is a read-only daemon IPC method used by
`agentmonitors monitor explain <monitorId>` ([005 §6](./005-cli-reference.md)). It walks one
monitor through the persisted pipeline state and returns stages for:

1. Definition: scanned `MONITOR.md`, source resolution, and source scope validation
2. Scheduling: persisted `monitor_state.last_observation_at`, due state, and next due time
3. Observation: the newest `observation_history` row that describes a source call, or the pause
   while retained work remains (005 §6, "Which history rows each stage reads")
4. Notify state: accepted debounce/rollup batches (§4.7) and active throttle suppression, including accepted batches beside definition failures, plus the
   throttle discard count derived from `observation_history` (§4.2). With a nonzero count, a quiet (`no-change`) Observation stage reports the
   discards instead of saying the target has not changed
5. Materialization: an outstanding dropped observation (§2), then retained retries, then recent
   `monitor_events`
6. Projection and delivery: `session_event_state` joined to `agent_sessions`, reported as
   `unread`, `claimed`, or `acknowledged`. When a session's unread normal/low events are already
   claimed with no fresh work remaining, or a same-band lease exists, this stage additionally
   reports a `reminderSuppression` finding: `no-new-work` means no new pending work;
   `reserved-in-flight` means a temporary reservation is holding the next batch. A live lease is
   never remediated by acknowledgment. Older claims cannot suppress fresh pending observations.

Each stage carries a `status` of `ok`, `pending`, `healthy`, or `failure`:

- `ok` — the stage produced the signal the next stage needs.
- `pending` — the stage is intentionally holding (debounce/rollup/throttle) or has not run because an
  upstream stage has not produced its input.
- `healthy` — the stage ran successfully and the correct outcome was "no work to do": the watched
  target genuinely did not change. A `no-change` or `rebaselined` observation outcome is `healthy`,
  **not** a `failure` — an idle monitor is not a bug. When the latest observation is `healthy` and
  no accepted notify batch remains, downstream materialization and delivery report `healthy`
  rather than `failure` for the expected absence of events/projections. Accepted debounce/rollup
  work from earlier ticks keeps those stages `pending` while no event has materialized; a quiet
  latest tick cannot erase that work (005 §6, #574). The verdict for a genuinely idle monitor is therefore an
  affirmative `healthy` at the observation stage (e.g. "Source ran, observed 0 changes — your watched
  target genuinely hasn't changed (not a bug).").
- `failure` — a real fault: invalid definition, errored observe, a zero-file match diagnostic, an outstanding dropped observation, terminal retained work, or a missing expected projection.
  (An unreachable daemon is **not** itself a stage failure: the CLI falls back to an in-process read
  of the persisted store — see the no-daemon fallback below.)

For an `errored` observation with a nonempty string `observationData.error`, the observation
stage is `failure` with reason `Source observation failed: <displayed error>` and the existing
observation data in `details`. Reasons strip VT escape sequences and C0/DEL/C1 controls, collapse
whitespace to a single line, and cap the error at 512 Unicode code points including a trailing
`...` when truncated. Missing/empty/non-string errors retain the generic errored-stage reason.
This is a read-only display transformation: `details`, history JSON and stored audit bytes remain
unchanged. The existing verdict severity ordering still applies; another failure may win the
verdict without removing this observation-stage diagnostic. Verified: `source-error-state.test.ts`
and the CLI socket/fallback tests in `incoming-changes-diagnostics.test.ts` (Refs #305).

While the monitor has an outstanding dropped observation (§2, "Admission outcomes when the outbox
cannot retain a suffix"; an observation a hold refused, §4.7, and a skipped terminal retry, §2.7,
are drops too), the materialization
stage is `failure` with reason
`<count> observation(s) were dropped because the runtime could not keep them; the newest,
<which>, failed: <displayed error>`. The count covers every kind of drop, and the error says which
kind the newest was. `<which>` is `observation <position> of <spanSize>` (or `an observation` when
no position was recorded, as for a refusal or a skipped retry), followed by `(<objectKey>, "<title>")` with whichever
of the two were recorded; the error uses the display rule above. `details.unretainedObservationLoss` carries the same fields as doctor's
`unretainedObservationLoss`, with `recordedAt` as an ISO string. This branch precedes the
retained-retry branches: retained work can still be recovered and a drop cannot. The stage stays
`failure` until every drop is superseded (§2): a quiet tick, a notify hold, an observe failure or
events for other keys leave it failing. The observation stage reads only rows that describe a
source call: a drop row, a skipped retry's row and the retained-work drain's reports belong to
Materialization, and while retained work remains the source is not called, so Observation reports
that pause instead (005 §6, "Which history rows each stage reads", #591). Verified: `unretainable-suffix-admission.test.ts`, `hold-refusal-loss.test.ts` and, through a
real `daemon run` socket after a quiet scheduled tick, `apps/cli/src/retry-diagnostics.test.ts`
(Refs #497, #575).

Held-notify diagnosis reads accepted batches independently of definition health.
Incomplete captured rollup metadata (including missing/null `monitor` or
`frontmatter`) leaves `window` and `timezone` as `unknown`; the batch count and
rest of the report remain available without repairing the stored envelope.
Release diagnosis follows tick's read-only predicates in order: duplicate discovery,
then `staleActiveSessions` (including the recent-declaration exemption), active
workspace/global declarations and owner status, source resolution, definition
reconstruction and scope validation, older retained materialization work, captured
envelope validation and effective policy comparison, then scheduling if no edit
will drain the batch first. It does not perform any of those mutations.
A live watcher can own a valid admitted definition outside the scanned tree.
Scan absence alone is not a release barrier: both reports share tick's read-only
resolution of the scanned candidate or first held envelope's captured path,
then the live owner's admitted path. Source and scope checks use that resolved
definition. An empty-tree tick can leave watcher admission open; the watcher
can release due work without a definition repair. Definition discovery stages
still describe the requested tree independently of that hold's eligibility.
If the scan finds a second valid same-id file, both reports retain the accepted
count and classify that ambiguity as `definition-rejected`; neither report aborts.
The next tick still refuses the ambiguity and retains its held work. Other errors
from reading the current definition propagate normally.
A tick can overlap either report in the daemon. The report **MUST NOT** hold a query open while it
waits for a definition, since that fails the tick's writes, and a tick that takes over the monitor's
admission meanwhile does not by itself make its definition `definition-rejected`. A definition that
moves during the read can still be reported that way once.
Both report methods expose the first known prerequisite as `releaseBarrier`:

| Value                 | Derivation and remedy                                                                                                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `none`                | No known prerequisite blocks this batch; stored pacing, source cadence and execution still apply.                                                                                                                                             |
| `definition-rejected` | Missing/unreadable/ambiguous persistent definition, invalid persistent scope or schedule, or duplicate ids aborting the tick; fix the definition.                                                                                             |
| `source-unavailable`  | Registry resolution fails; restore the source registration.                                                                                                                                                                                   |
| `owner-inactive`      | The active-declaration query excludes its ended/missing owner; no tick releases this batch under that owner and there is no file to edit.                                                                                                     |
| `owner-suspended`     | The owner is suspended for host loss ([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)). The batch is kept and releases under its notify policy after a resume; it is discarded if the suspension expires.           |
| `declaration-retired` | Legacy or inconsistent state has held envelopes with an absent/reaped declaration. Retirement consumes holds and admission checks declaration/owner liveness under the same SQLite writer lock (§6.4), preventing new holds after retirement. |
| `workspace-mismatch`  | An active declaration and owner do not belong to the requested workspace/global query; inspect the declaring workspace.                                                                                                                       |
| `declaration-invalid` | An ephemeral definition cannot rebuild or pass scope/schedule validation; restore a compatible source or declare a replacement, which does not release the original batch.                                                                    |
| `retained-work`       | The same oldest-retry query tick drains first is nonempty; inspect retry diagnostics and repair terminal retries. A read cannot predict whether a due attempt succeeds.                                                                       |
| `capture-invalid`     | Tick's captured-envelope validator or effective policy key rejects retained data; restore captured data from a trusted backup, without borrowing the current definition's semantics.                                                          |

`blockedByDefinition` retains its persistent-definition meaning, including an
unresolved source in a persistent definition. It is false for ephemeral source,
owner and retirement barriers and for retained-work/capture barriers; it does not
assert eligibility. `none` is a snapshot, not a promise that the next tick emits:
concurrent edits, cadence, watcher ownership, in-flight admission, transactional
failures and deliberate artifact filtering still apply. Diagnosis changes neither
release timing nor retention policy. An existing disposition is not proof that no hold remains:
if both are persisted, `doctor` lists the actual hold and `monitor explain` uses it for the notify
stage instead of reporting only the receipt. `held-notify-report.test.ts` exercises both
surfaces, read-only persistence, stale-owner and recent-declaration clocks,
interrupted-close database reopen, source restoration, and real release/retention
outcomes (Refs #574).

The method MUST NOT mutate runtime state. **It MUST scope to the requested workspace.** The fallback
database can contain multiple workspaces with the same `monitorId`. The materialization stage
filters `monitor_events` to `workspacePath` (plus workspace-agnostic events).
The explain delivery stage and the doctor delivery rollup MUST scope projections to both sides:
the event must belong to the requested workspace or have no workspace, and the recipient must
belong to the requested workspace or be global. For example, a global lead's projection of a
workspace B event is excluded from diagnostics for workspace A, while its projections of workspace
A and workspace-agnostic events are included. Verified by `explain-projection-workspace.test.ts`
(Refs #725).

_Current._ Explain's reminder counts and workspace-requested hook diagnoses MUST count only
the session's events in that workspace and workspace-agnostic events, including claimed,
pending and reserved work. For example, a global session's workspace B event cannot add a
low-urgency hold to workspace A, while a workspace-agnostic event remains visible in both.
An unscoped hook diagnosis retains its session-wide view. The event's stored workspace provides
the scope, including after reopening existing databases. `workspace-diagnosis.test.ts` checks
both workspace reports and global events after reopening (Refs #748).

Scoped `hook.diagnose`, `monitor.explain` and `doctor.report` daemon replies confirm the applied
`workspacePath`. An empty workspace path is rejected in the request. A missing or different
confirmation fails `monitor explain` and `doctor` with a restart message and no local database
read. Hook debug reports the diagnosis error on stderr after attempting delivery. Unscoped
legacy hook requests retain their original reply shape.

Delivery event summaries carry the stored producer workspace so hook debug can count the
workspace and global events in the reservation and settled-event recheck. A null workspace
denotes a global event. A missing workspace leaves the event out of those counts. Workspace
metadata affects diagnostics only. Delivery selection, sizing and stdout remain session-wide.
The cap diagnostic uses the recheck's same remainder predicate as the pending-work marker. It
reports scoped reservation and remainder counts when the remainder includes scoped events; otherwise
it reports deferral without counts. The earlier sizing preview does not supply diagnostic counts.

If events exist but there is no lead session matching the workspace (including global sessions),
the delivery stage reports that no lead session is registered. If the daemon socket is unavailable,
the CLI does **not** fabricate a scheduling failure: because `explainMonitor` is a pure read over the persisted store, the
CLI runs the **same** method in-process against the local SQLite DB (`explainMonitorInProcess`) and
returns the real per-stage diagnosis built from the last persisted tick (#150). A monitor that fired
before the daemon stopped is therefore diagnosed truthfully — never reported as a false scheduling
failure. Only when the daemon is unreachable **and** the store holds no persisted state for the
monitor (no `observation_history` and no `monitor_events` rows) does the CLI emit an actionable
remediation message instead of a report ([005 §6](./005-cli-reference.md)). The in-process fallback
fires **only** when a connection failure prevents the request from being sent (socket refused or
absent, or connection timeout). If no reply arrives after sending, the command exits 1
with the daemon connection error.

### 10.8 One daemon per user (_target_)

> **Status: target** (Refs #808). Replaces the one-daemon-per-workspace shape of
> [§10.2](#102-daemon-run--continuous-loop--unix-socket-server) and [§10.3](#103-socket-path-resolution).
> Current behavior hashes the workspace path into the socket and database paths, so every repository
> and every worktree a host opens gets its own daemon, and idle reaping is the only thing that stops
> them piling up. Reaping then stops monitoring that a person still relies on (issue #808).
>
> **Built in steps.** The order is in the [roadmap](./roadmap.md) under G23. _Current:_ everything one
> workspace owns in a daemon (database, command journal, watchers, tick loop, Codex delivery and idle
> clock) is one unit, `WorkspaceHost` (`apps/cli/src/workspace-host.ts`), and several can run in one
> process: a stuck observation in one does not delay another's tick, and one can close its database
> and later reopen it while the others run. Verified by
> `apps/cli/src/workspace-host.integration.test.ts`. `daemon run` still hosts exactly one.
>
> **Does not wait for a verified host surface** (#831). Detach counts the sessions the idle reaper
> counts today: until a surface is verified ([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)),
> inactivity retirement ([§6.2](#62-inactivity-retirement-for-unverifiable-sessions-current)) is what
> ends an unverifiable session, and with it the workspace's attachment. A verified surface later
> makes detach more exact without changing its rule.

**Property.** At most one daemon runs for each user and data root ([§10.2](#102-daemon-run--continuous-loop--unix-socket-server))
at any time, however many repositories, worktrees and sessions are open. Daemons never accumulate.

**Shape.**

- The daemon listens on one per-user socket, `<dataRoot>/agentmonitors/daemon.sock`, with the
  long-path fallback and permission rules of [§10.3](#103-socket-path-resolution) and
  [§3.1](#31-local-data-permission-model--the-local-trust-boundary-current).
- It hosts any number of **attached workspaces**. Each workspace keeps everything it has today: its
  own database and command journal under `workspaces/<hash>/`, its monitors directory, its watchers,
  its Codex delivery, its channel leases and its poll schedule. Separate databases mean no data
  migration, and one workspace's database fault cannot corrupt another's.
- **Attach request.** A client attaches a workspace with one request that carries the workspace
  path, its monitors directory, `pollMs`, `reapAfterMs`, its database path and the **environment**
  its monitored commands run with. The environment is the starting client's, as each workspace's
  daemon inherits it today; one workspace's environment is never used for another's commands or
  sources. A later attach of an already attached workspace replaces these settings from the next
  tick, and the daemon logs the change. Detaching discards them.
- **Routing.** Every workspace-scoped IPC request, including every session-scoped one, names its
  workspace, and the daemon routes it to that workspace, attaching it first if needed. A request whose
  workspace is unknown and cannot be attached is refused with that reason rather than searched for
  across databases.
- **Overrides.** `--socket`, `AGENTMONITORS_SOCKET` and `AGENTMONITORS_DB` keep their meaning: an
  explicit override runs an isolated daemon at that path, as tests and deliberate isolation need. An
  `AGENTMONITORS_DB` override is the one case where several workspaces share a database, as
  [§10.3](#103-socket-path-resolution) allows today.

**Start or join.** A hook client (`session start`, and any other command that lazily boots) MUST start
a daemon only when none is answering at the per-user socket, and otherwise use the running one:

1. Probe the per-user socket. If a compatible daemon answers, attach the workspace and continue. No
   process is spawned.
2. Otherwise check the start-attempt record (below). While a backoff is in force, do not spawn and do
   not wait: return at once with a one-line diagnostic naming the backoff and `agentmonitors doctor`.
   The host session is not opened. The first hook after the backoff ends that finds a daemon, or
   starts one, opens it, as a resume ([§6.1](#61-session-identity)).
3. Otherwise take the **spawn lock**, `<dataRoot>/agentmonitors/daemon-spawn.lock.d`: an
   owner-only exclusive `mkdir` holding the holder's pid and start time. It is distinct from the
   daemon's own bind lock ([§10.2](#102-daemon-run--continuous-loop--unix-socket-server)), so the
   spawned daemon can bind while its starter still holds the spawn lock. Probe once more, then spawn
   one detached `daemon run` and wait up to 8 seconds for its socket.
   - A client that finds the spawn lock held by a live holder waits for the socket for at most
     2 seconds, then returns as in step 2 without spawning.
   - A holder is stale when its process is gone, checked by pid and start time as in
     [008 §5](./008-reliability-process-hygiene.md), or when the lock is older than 30 seconds. A
     stale lock is taken over. The daemon's bind lock uses the same identity check.

Many hooks firing at once therefore produce at most one spawn and at most one 8-second wait, and a
daemon that keeps failing to start produces at most one spawn per backoff interval.

**Start-attempt record.** The daemon's starters keep a per-user, owner-only record of the **10 most
recent** start attempts at `<dataRoot>/agentmonitors/daemon-starts.json`, oldest dropped first. The
record carries a schema version. Each entry holds the attempt time, the starting client's pid and CLI
version, what started it (`hook` or `manual`), and its outcome: `started`, `failed` (exit code or
signal) or `timed-out` (no socket within the wait). A failed or timed-out entry also holds a bounded
tail of the daemon log (at most 20 lines or 4 KiB).

- **One writer.** Only the holder of the spawn lock, or a person's `daemon run`, writes the record,
  with write-then-rename. Waiters never write it, so neither a lost update nor a storm of waiters can
  change the failure count.
- **Backoff.** After `n` consecutive `failed` or `timed-out` attempts of any origin, hook clients do
  not spawn again until `min(5 s × 2^(n−1), 10 min)` after the latest one. A `started` outcome resets
  the count. A backoff end more than 10 minutes in the future, as after a clock step back, is treated
  as 10 minutes from now. A person running `agentmonitors daemon run` directly ignores the backoff.
- **Visibility.** `doctor` shows the record, the current consecutive-failure count, when the backoff
  ends and the log tail of the latest failure. `daemon status` reports the count and the end of the
  backoff when no daemon answers.

**Version compatibility.** With CLIs pinned per repository, mixed versions on one machine are the
normal case. The `daemon status` reply carries the daemon's CLI version and an IPC protocol version,
and the daemon serves every client within a supported protocol window that spans at least the
previous minor release.

- A client whose CLI version is **newer** than the daemon's MUST ask it to drain and restart on
  the newer version (see Decisions below), recording the attempt. An older client inside the window
  uses the daemon as it is.
- A client with an **older** protocol than the window MUST NOT spawn beside the newer daemon or ask
  it to restart, so two versions cannot alternate. Its hook reports, in one line and in `doctor`,
  that this repository's CLI is too old for the running daemon and needs an upgrade.

**Lifecycle.**

- The process does not idle-reap. With no attached workspace it ticks nothing and arms no timers
  beyond its socket, so its idle cost meets [008 §8](./008-reliability-process-hygiene.md). It stops
  on a signal, `daemon stop` or a drain-and-restart, and logs why and when, as in
  [§10.2](#102-daemon-run--continuous-loop--unix-socket-server).
- Idle handling moves down to the workspace. A workspace stays attached and ticking while it has a
  live session ([§6.3](#63-session-liveness-by-host-process-and-suspension-currenttarget)), a session whose
  liveness is unknown, such as a headless `session open`, until inactivity retires it
  ([§6.2](#62-inactivity-retirement-for-unverifiable-sessions-current)), or a live channel lease. It detaches,
  stopping its ticks and closing its database, `reapAfterMs` after the last of those ends. Detaching
  logs the workspace, the time and the reason. A later request reattaches it, and each source resumes
  from its own durable state. A workspace's command journal is swept when it attaches
  ([008 §4.2](./008-reliability-process-hygiene.md)), so a detached workspace's leftover commands
  are swept at its next attach.
- **Fault isolation.** Each workspace ticks on its own schedule. A slow observation in one workspace
  MUST NOT delay another workspace's due tick beyond that workspace's poll interval. A workspace whose
  database cannot be opened is reported and left detached, while the others keep running.
- **Crash.** One crash now stops every workspace's monitoring. The next hook client restarts the
  daemon through start or join, within the backoff. Start or join, the start-attempt record and its
  backoff are already current per endpoint (§10.2, issue #536); moving to the per-user socket changes
  only their key.

**Migration.**

- An upgraded client that finds a live per-workspace daemon from an earlier release, at the
  workspace's legacy socket, its `/tmp/agentmonitors-<uid>/` fallback or the global default
  `<dataRoot>/agentmonitors/agentmonitors.sock`, keeps using it until it stops. The per-user daemon MUST NOT attach a workspace whose
  database a live legacy daemon holds; it reports that workspace in `doctor`.
- The reverse must also hold: an **older** CLI that knows only its per-workspace socket must not boot
  a legacy daemon on a database the per-user daemon has attached. While a workspace is attached, the
  per-user daemon therefore holds that workspace's legacy bind lock (`<legacy socket>.lock.d`) with
  its own identity, so an older `daemon run` meets its existing "startup lock held" refusal.
- A channel server ([006 §12](./006-agent-integration.md)) that started against a legacy socket
  re-resolves its socket when that socket stops answering. Until then, lease matching accepts its
  heartbeat by workspace, as it does today for a relative socket path.
- The persisted `socket` field in `.claude/agentmonitors.local.md` and the `doctor` socket checks
  move to the per-user socket.

**Decisions** (Mike, 2026-12-18).

- **No idle exit.** The per-user daemon never exits for being idle, even with no workspace
  attached. A resident daemon with nothing attached costs close to nothing, and exiting would reopen
  the start-storm risk this section closes. It stops only on a signal, `daemon stop` or a drain-and-restart.
- **Newer replaces older, never the reverse.** A newer CLI asks the running daemon to **drain and
  restart** on the newer version. Draining stops admitting new requests and ticks, lets in-flight
  ticks finish, releases unexpired delivery reservations so their work returns to pending, and keeps
  held notify work in its durable rows for the replacement to resume. The old daemon then exits and
  the newer client starts the replacement through the spawn lock. An older CLI never replaces a newer
  daemon.

**Required tests** ([004](./004-validation-testing.md)):

- Concurrent hook starts produce one daemon and one `started` entry; waiters write nothing.
- A daemon that fails to start is retried no sooner than the backoff, and the record keeps exactly
  the 10 latest attempts.
- Two workspaces in one daemon keep isolated sessions, events, cursors and command environments
  across a restart, and a later attach with different settings applies them.
- A slow observation in one workspace does not delay the other's tick.
- A headless session's workspace keeps ticking with no hook activity (issue #808).
- A live legacy daemon is never joined by the per-user daemon, and an older CLI cannot boot a legacy
  daemon on an attached workspace.
- A newer client drains and replaces an older daemon without losing a reservation or held notify
  work, and an older client reports the mismatch without spawning.

## 11. Agent Integration (Adapters)

### 11.1 The `AgentRuntimeAdapter` contract

Every host integration is defined as an `AgentRuntimeAdapter` object with five members:

- `name: string` — unique identifier for the adapter
- `hookEventMap: Partial<Record<AgentLifecycleEvent, string>>` — maps supported lifecycle events to host hook names for bookkeeping; unsupported points are omitted and a mapping does not guarantee advisory injection
- `defaultHookStatePath(input): string` — computes the default path for the hook-state file
- `createSessionInput(input): OpenSessionInput` — builds the `OpenSessionInput` to pass to `runtime.openSession()`
- `materializeHookState(state): Record<string, unknown>` — serializes `SessionHookState` to a JSON-serializable object for writing to disk

Verified: `libs/core/src/adapter/types.ts` — `AgentRuntimeAdapter` interface (lines 7–22).

### 11.2 The `claudeCodeAdapter`

The built-in exports are `claudeCodeAdapter` (name: `'claude-code'`) and `codexAdapter` (name: `'codex'`). `claudeCodeAdapter` is registered by default in `AgentMonitorRuntime` and is the adapter used by the current CLI commands.

The `hookEventMap` maps delivery and session lifecycle events to Claude Code hook names:

| `AgentLifecycleEvent` | Claude Code hook name |
| --------------------- | --------------------- |
| `session-opened`      | `SessionStart`        |
| `session-dormant`     | `SessionEnd`          |
| `turn-interruptible`  | `PreToolUse`          |
| `turn-ended`          | `Stop`                |
| `turn-idle`           | `TeammateIdle`        |
| `pre-compact`         | `PreCompact`          |
| `post-compact`        | `PostCompact`         |

Verified: `libs/core/src/adapter/claude.ts` — `claudeCodeAdapter.hookEventMap` (lines 31–39).

The delivery lifecycles (`turn-interruptible` → `PreToolUse`, `turn-idle` → `TeammateIdle`, `post-compact` → `PostCompact`) are the events at which Claude Code will invoke the corresponding hooks, causing the CLI to call `hook.claim`.

### 11.3 Hook-state path derivation

The Claude default hook-state path is derived by `defaultHookStatePath()`:

```text
<workspace-or-cwd>/.agentmonitors/sessions/<encoded-host-session-id>/hook-state.json
```

`<workspace-or-cwd>` is `input.workspacePath` if provided, otherwise `process.cwd()`.

Codex uses the separate `.agentmonitors/codex-sessions/` directory with the
same encoded ID and filename. The directories keep projections isolated when
both hosts use the same session ID. Explicit hook-state paths remain caller-owned.

`<encoded-host-session-id>` is the `hostSessionId` with each character that is not in `[A-Za-z0-9_-]` replaced by `~<hex-codepoint>` (zero-padded to 2 digits). The strings `.` and `..` are additionally escaped to prevent path traversal. An empty encoded result becomes `_empty`.

Verified: `libs/core/src/adapter/hook-state-path.ts` and the host adapters.

> **Status: current** (Refs #336). `.agentmonitors/` is host-agnostic runtime state, not
> source-controlled project content: `defaultHookStatePath()` derives its location, and `refreshHookState()` creates it (via `writeJsonAtomic()`'s parent-`mkdir`) the moment a session
> opens (`openSession()` calls `refreshHookState()` immediately), before any project-level
> opt-in. Every file under it — currently just `hook-state.json` per session — is a materialized,
> regenerable projection of the runtime's SQLite store (`RuntimeStore`, never the source of
> truth), so the directory is always safe to delete; it is recreated on the next session open or
> tick. It is project-local (rooted at the workspace, not the user's data dir), so it is a
> `.gitignore` concern like `.claude/*.local.*`: `agentmonitors init` (bare or `--enable-only`)
> ensures `.gitignore` ignores both (`apps/cli/src/commands/init.ts` — `ensureGitignore()`).
> Prettier reads `.gitignore` by default, so that line also keeps these files out of a project's
> format check. Prettier reads only the `.gitignore` in the directory it runs from, so a format
> check run from above a nested workspace needs its own rule.

### 11.4 Hook-state materialization

`materializeHookState()` passes through all `SessionHookState` fields unchanged. The on-disk JSON object therefore contains: `sessionId`, `updatedAt`, `unread` (with `low`, `normal`, `high`, `total`), `hasPendingHigh`, `hasPendingNormal`, `hasPendingLow`, `latestHighTitles`.

Verified: `libs/core/src/adapter/claude.ts` and `libs/core/src/adapter/codex.ts` — `materializeHookState()`.

### 11.5 Codex adapter (_target_)

The lifecycle mapping and hook-state projection are implemented in
`libs/core/src/adapter/codex.ts`. Active steering, reservation-wide wake decisions,
and control binding verification are current. On Codex 0.172.0, the transport MUST release idle
work to hooks. `wake-on-delivery` has no effect on that version. Safe idle injection and waking
remain target for a host that enforces idle acceptance.
Session records can persist a verified control socket
path and thread identity as a complete binding. Omission preserves a binding on
same-workspace refresh; a workspace change without a fresh binding or an explicit
null clears it. Materialized monitor events retain their revision's
`wake-on-delivery` permission, with legacy events defaulting to false.

A second, Codex adapter serves CLI and desktop with the lifecycle and fallback contract in
[006 §11.3](./006-agent-integration.md#113-the-matrix) and
[§11.4](./006-agent-integration.md#114-cli-vs-desktop-surfaces). Its app-server transport is
specified in [006 §11.8](./006-agent-integration.md#118-codex-app-server-transport-target).
Push requires a lead session's hook ID and workspace to be verified against a loaded thread on the
shared control socket at session open and revalidated on reconnect; other sessions retain hooks.
The runtime supplies each live reservation's wake decision under the canonical permission and
revision rules in [001 §3.8](./001-monitor-definition.md#38-wake-on-delivery-target); the decision
does not change urgency or settling.

At an idle boundary the transport requests `turn-interruptible` through the shared reservation path
first, so the runtime decides settled high and normal work using §9.1, §9.2 and
[§9.1.1](#911-cross-monitor-coalescing-window-issue-441), including withholding normal while high
settles and combining a due normal reminder with settled high. After resolving that reservation, a
transport with host-enforced idle injection MUST recheck that the thread is idle before requesting
`turn-idle` through the same path for low work (§9.3). On Codex 0.172.0 the transport uses the
original idle observation to request `turn-idle` and releases any resulting reservation to hooks.
A null decision does not authorize inventing a claim. During an active turn, a
normal-only reservation MUST be released immediately and MUST NOT be re-attempted for push until
idle, leaving its rows available to hooks. Only settled high and its coalesced normal reminder may
push mid-turn. Standalone normal and low may push on Codex only when the host enforces idle
acceptance. Claude can surface standalone normal mid-turn. The hosts share urgency, settling,
coalescing and claim-state semantics, while this push timing differs. Idle injection does not wake.

## 12. Durable pending work (_current_)

Each database MUST use `monitor_events` and its `session_event_state` projections as the sole
record of pending deliveries (AP2). Hook state is derived from these records (§8). A matching lead
session continues to receive projections for persistent monitors while dormant. For example, if
two changes are recorded after a session closes, reopening the same host session after a daemon
restart makes both events available through `events list --unread`. Acknowledging them updates the
session's projections.

Verified by `cli.integration.test.ts` — "catches up on events emitted while dormant after a daemon restart".

Enabling a workspace changes which database it uses. Events and session projections recorded before
that stay in the shared database and are not migrated; `init` reports them and how to read them
([005 §2](./005-cli-reference.md#bootstrap-form-init)).

## 13. Example Flows

### 13.1 Debounced high-urgency burst

1. a high-urgency monitor emits two observations on a tick
2. notify dispatch stores them in pending debounce state (`notifyState.pendingDebounce`); no `monitor_events` rows are created yet
3. a later tick arrives at or after `dueAt` (15s later); the flush path emits the accumulated batch
4. two events are persisted and projected into matching lead sessions via `session_event_state`
5. after the settle window has elapsed, `turn-interruptible` claims them as a concrete high-urgency delivery with a populated `events` array

**What this example proves:** high urgency is not necessarily immediate; debounce acts before event persistence; delivery timing and unread state are separate concerns; the 15-second settle window appears at two places — the default `notify` config for high urgency, and the `claimDelivery` age filter.

### 13.2 Low-urgency background reminder

1. a low-urgency event is persisted and projected into a session
2. `turn-interruptible` returns `null` (low urgency is not delivered here)
3. `turn-idle` evaluates `shouldSendLow`: `pendingEventsForSession(sessionId, 'low').length > 0` and no low-urgency reservation is active → returns a `DeliveryClaim` with `message: reminderMessage()` (§9.2's wording contract); the delivering transport then appends its own session-scoped action step
4. the event remains unread until explicitly acknowledged

**What this example proves:** `low` urgency is real runtime behavior, not schema-only metadata; idle-time delivery differs intentionally from interruptible delivery.

### 13.3 Coalesced normal reminder, then its suppression (issue #333)

1. a `urgency: normal` monitor emits a change; the event is persisted and projected into a lead session (unread, unclaimed)
2. `turn-interruptible` evaluates the §9.2 guard — fresh pending normal work exists and no same-band reservation is active → returns a `DeliveryClaim` with `message: reminderMessage()` and an empty `events` array; the delivering transport appends its own action step naming the ack command, so the recipient can explicitly complete handled work, **and claims the event** (`markClaimed` sets `firstNotifiedAt`; not acknowledged)
3. a **second** `turn-interruptible` claim finds the event unread-but-claimed → the guard no longer holds → returns `null` (no new pending work exists; a fresh unclaimed normal event restores the reminder independently of the older claim, §9.2)
4. `monitor explain <id>` reports the `delivery` stage as `ok` with a `reminderSuppression` finding naming the reason (`no-new-work`), so the `null` is explainable rather than silent

**What this example proves:** the normal reminder fires on the first claim (it is _not_ silently swallowed); batch-level coalescing means a repeat claim without fresh work is intentionally quiet; claiming is not acknowledgment (the event stays unread and durable); and the "why nothing surfaced" answer is inspectable via `monitor explain`, never presented as bare silence. This is the resolution of the blind-study S3 F2 report: a first-run subject who claimed once, then claimed again, saw `null` the second time and mistook intended coalescing for a broken delivery path.

## 14. Validation Implications

Runtime and persistence tests should be able to prove:

- stateful source state survives runtime restarts (persisted via `monitor_state.source_state`)
- schedule matching respects configured timezone via `Intl.DateTimeFormat`
- high-urgency delivery waits for the 15-second settle window before `claimDelivery` returns a payload
- fresh normal/low batches surface despite older unacknowledged claims, while repeated claims without new work stay quiet
- low-urgency delivery happens only at `turn-idle` lifecycle points
- events project only into matching lead sessions (role filter in `insertEvent`)
- scope filters query `queryScope` rather than source payload internals (post-query filter in `listEvents`)
- snapshot diffs are keyed by `(workspacePath, monitorId, objectKey)`
- claimed events remain unread until acknowledged (`markClaimed` does not set `acknowledgedAt`)
- `daemon once` does not start a socket server; `daemon run` refuses to start if the socket is already in use

## 15. Persistence Schema (Appendix)

This section is normative. Column names use the SQLite snake_case form as defined in `libs/core/src/storage/schema.ts`. All IDs are ULIDs. All timestamps are SQLite `INTEGER` columns stored as Unix epoch seconds (via Drizzle's `{ mode: 'timestamp' }`).

Verified: `libs/core/src/storage/schema.ts` (entire file); `libs/core/src/storage/db.ts` (DDL, lines 50–156).

### `monitor_events`

Corresponds to the `monitorEvents` Drizzle table. One row per materialized observation. Rows are immutable after insertion.

| Column                   | Type                     | Notes                                                                                                          |
| ------------------------ | ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `sequence`               | INTEGER PK AUTOINCREMENT | Private equal-time materialization tie-break                                                                   |
| `id`                     | TEXT NOT NULL UNIQUE     | Public ULID identity                                                                                           |
| `workspace_path`         | TEXT nullable            | Path to the workspace; `NULL` for global events                                                                |
| `monitor_id`             | TEXT NOT NULL            | Stable monitor identifier                                                                                      |
| `source_name`            | TEXT NOT NULL            | Source plugin name                                                                                             |
| `urgency`                | TEXT NOT NULL            | `low \| normal \| high`                                                                                        |
| `title`                  | TEXT NOT NULL            |                                                                                                                |
| `body`                   | TEXT NOT NULL            | Defaults to `''`                                                                                               |
| `summary`                | TEXT NOT NULL            | Defaults to `''`                                                                                               |
| `payload`                | TEXT NOT NULL            | JSON; defaults to `{}`                                                                                         |
| `snapshot_metadata`      | TEXT NOT NULL            | JSON; defaults to `{}`                                                                                         |
| `snapshot_text`          | TEXT nullable            | Full snapshot content if provided                                                                              |
| `diff_text`              | TEXT nullable            | Line-level diff vs. previous snapshot                                                                          |
| `object_key`             | TEXT nullable            | Snapshot and diff keying                                                                                       |
| `query_scope`            | TEXT NOT NULL            | JSON; defaults to `{}`                                                                                         |
| `tags`                   | TEXT NOT NULL            | JSON array; defaults to `[]`                                                                                   |
| `created_at`             | INTEGER NOT NULL         | Observation timestamp; after a clock step, that of the object's latest earlier one (§1.1.7)                    |
| `acquired_at_ms`         | INTEGER nullable         | When a poll returned, or a watched batch arrived after a clock step (§1.1.7), in epoch milliseconds; else NULL |
| `admission_sequence`     | INTEGER nullable         | Retry admission position; see below (§2)                                                                       |
| `definition_fingerprint` | TEXT nullable            | Observing definition's fingerprint (§5.3)                                                                      |

`admission_sequence` is set only on an event completed from the retry outbox: the position its
retry reserved in the materialization order when it was queued (`0` for a retry queued before
positions were reserved). `NULL` means the event was admitted where it committed, at `sequence`.
Supersession of a dropped observation compares admission positions (§2).

`definition_fingerprint` is the fingerprint of the definition the observation was made under,
computed from the envelope's monitor snapshot at materialization (§5.3). An event completed from the
retry outbox carries its stored envelope's fingerprint, supplied by the completing caller with the
rest of that envelope's materialization, never the current definition's. `NULL` on rows from before
the column existed.

Both columns are additive. The materialization-order rebuild of a pre-`sequence` table carries each
of them when the old table already has it and copies `NULL` otherwise; the migration then adds any
still missing and creates the object-key index on the rebuilt table.

A database written before the `sequence` column existed (every released version through
0.13.0) is rebuilt on first open. Columns the current schema does not define, such as
0.0.1–0.3.0's `event_kind` or a column an operator added, are carried across nullable
unless they have a default; see §5.2 for the full column, index and failure policy.

### `monitor_snapshots`

Stores the full text content of each snapshot for diff computation. Keyed by `(workspace_path, monitor_id, object_key)`.

| Column           | Type                     | Notes                                       |
| ---------------- | ------------------------ | ------------------------------------------- |
| `sequence`       | INTEGER PK AUTOINCREMENT | Private durable materialization order       |
| `id`             | TEXT NOT NULL UNIQUE     | Public ULID identity; not an ordering key   |
| `workspace_path` | TEXT nullable            |                                             |
| `monitor_id`     | TEXT NOT NULL            |                                             |
| `object_key`     | TEXT NOT NULL            |                                             |
| `event_id`       | TEXT NOT NULL            | Logical reference to `monitor_events.id`    |
| `content`        | TEXT NOT NULL            | Full snapshot text                          |
| `created_at`     | INTEGER NOT NULL         | Epoch seconds for diagnostics, not ordering |

`RuntimeStore.saveSnapshot()` allocates the sequence through SQLite;
`latestSnapshot()` selects the greatest retained sequence for the scoped object. See
§5.2 for rollback, deletion, reopen and legacy migration semantics. The public result
remains `{ content }`. Verified: `runtime/store.ts`, `storage/schema.ts`, `storage/db.ts`, and
`runtime/snapshot-materialization-order.test.ts`.

### Retained observations

Durable observations that could not complete deterministic materialization. Each keeps its stored
observation envelope and trusted local route, so a later attempt can re-enter materialization
without invoking the source or moving a source cursor again.

_Current:_ they are events in the events package ([009](./009-events-package.md)), in the tables it
owns: topic `monitor-event`, key `[workspace_path, monitor_id]` as JSON, and data
`{ admissionSequence, envelope }`. The step reaction `materialize` keeps their order and counts
attempts. An observation is appended only when it, or an earlier one of its monitor, could not be
saved. It is deleted once its event is saved, or it is skipped or dropped. Its record exposes:

| Field           | Notes                                                                            |
| --------------- | -------------------------------------------------------------------------------- |
| `id`            | The event's UUID. Retries queued before migration 11 had a ULID and got a new id |
| `status`        | `pending \| terminal`                                                            |
| `attemptCount`  | Failed automatic attempts since enqueue or re-arm                                |
| `nextAttemptAt` | `null` when terminal, or when waiting behind an older one                        |
| `lastError`     | Control-stripped, bounded safe diagnostic message                                |
| `envelopeBytes` | Stored size in UTF-8 bytes                                                       |
| `createdAt`     | When it was queued                                                               |
| `updatedAt`     | Last attempt or operator re-arm                                                  |

Only the oldest of a monitor is ever attempted, so only it can fail or become terminal. The others
report `Deferred behind an earlier observation that failed materialization.`

`admissionSequence` is the position it reserved in the `monitor_events` materialization order (that
table's AUTOINCREMENT counter) when it was queued. Its completed event keeps it (§2). It is `null` on
retries queued before positions were reserved.

The table that held them before, `materialization_retry_outbox`, stays empty (§3.2).

Capacity is 256 rows or 8 MiB of stored data per `(workspace_path, monitor_id)`, including
terminal rows, in UTF-8 bytes. Callers must supply ordinary
plain-data records and dense arrays of JSON primitives (excluding negative zero), apart from the
single typed `observedAt` Date. Class/built-in instances remain outside this supported domain even
if their prototypes have been replaced. Enqueue rejects detectable domain violations (including
BigInt, negative zero, nested Dates, proxies, accessors, cycles, and intrinsic object brands exposed
by Node) with a domain error before database mutation.
When an already-held debounce or rollup envelope fails materialization after a source-type
edit, retry admission **MUST** derive its source route from that captured envelope, just as
materialization does. The current definition must not replace the captured source, instructions,
effective urgency, observation content or timestamp. This routing rule does not reinterpret or
transform the source-owned opaque baseline. Verified by source-edit fault/success controls in
`poll-admission.test.ts`.

The full envelope is validated before route fields are read. Proxies, including revoked proxies,
are rejected before their traps can run; route accessors are rejected without invoking their getters.
Date detection uses an intrinsic brand check rather than traversing prototype chains, so an
ordinary object or array with a proxy prototype is rejected without executing inherited traps.
Known intrinsic brands are checked independently of prototype identity: Maps, Sets, boxed
primitives, buffers/views and other detectable built-ins cannot disguise their internal data as
plain records merely by replacing their prototypes.

The plain-data rule is a caller precondition, not authentication of arbitrary same-process object
provenance. JavaScript cannot generally distinguish an ordinary empty record from an object whose
prototype was replaced and whose private/native state has no exposed intrinsic brand (for example,
a private-field class, or some platform objects). Such values are unsupported even when early
validation cannot identify them. Sources must normalize their meaningful data into ordinary
records before constructing retry envelopes; successful validation is not proof that an arbitrary
object's hidden state was preserved. This boundary does not change the round-trip guarantee for
supported plain-data inputs.

`observedAt` must be a valid, unmodified Date instance: subclasses or own properties are rejected
without invoking their hooks. The validated instant is serialized explicitly as ISO text and
restored as a Date; a string timestamp is not an accepted substitute. A batch
enqueue uses one immediate transaction: if every failed sibling cannot fit, none is stored. Another
workspace or monitor has independent capacity. Runtime admission does not rely on that rejection:
it checks the domain and remaining capacity (`RuntimeStore.materializationRetryCapacity()`, the
same bound) first. It enqueues only a suffix that fits, and records an unretainable failure as
`errored` (§2, "Admission outcomes when the outbox cannot retain a suffix").

New records first become due after at least 1 second, measured from the instant the retry is
enqueued (_current_): backoff starts after source acquisition and prefix materialization, not at the
tick's start. An observation taken at `12:00:00.000` and admitted at `12:00:03.850` first becomes
due at `12:00:04.850`. Observation, event, envelope, source and notify timestamps remain
observation-time provenance and are never rewritten to repair the deadline. Retry times are stored in
milliseconds, so a deadline is exact. A record's `createdAt` is its enqueue time. `lastError` is a single-line diagnostic: C0/C1 controls, DEL and
Unicode line/paragraph separators are replaced with spaces, then the result is capped at 1,024
characters. The same rule applies at admission and every failed-attempt update.

Failed automatic attempts wait at least 5 seconds, 30 seconds, 2 minutes, and 5 minutes; the fifth
failed automatic attempt marks the row `terminal` and clears `nextAttemptAt`. Due queries return only
a monitor's oldest row, and never a terminal one. Terminal rows remain durable and consume capacity until an operator
explicitly re-arms or skips them (§2.7, "Operator repair"). Re-arm preserves the identity and
envelope and last error, resets attempts, and schedules the initial delay again. Skip records the
observation as an outstanding loss (§2) and deletes the row in one immediate transaction. Re-arming
or skipping a pending row is an invalid transition.

An attempt takes a synchronous function that renders the event from the retained envelope. The store
**MUST** refuse terminal work, and work behind an older observation, before calling it, and **MUST**
require the event's workspace, monitor, source and object identity to match the retained work. An
omitted observation object key defaults to the monitor ID, matching the normal runtime
materialization path; explicit keys, including the empty string, retain their own identity. Selection
of due work remains a runtime responsibility. The store owns the event, projection, cursor-seed and
snapshot writes plus the removal in one immediate transaction. Any rendering, write or removal
failure **MUST** roll back all of them, keep the retained observation, count the attempt and throw the
original error; the last-projected-session cache must likewise describe committed state. For example,
a failure removing the observation after writing its snapshot leaves neither a new event nor a
snapshot, and one more failed attempt. If the count cannot be saved either, the error names both
failures. Interpret and external asynchronous effects happen only after successful completion.

Missing identities raise `MaterializationRetryNotFoundError` with code
`materialization_retry_not_found`. Invalid lifecycle/completion transitions raise
`MaterializationRetryTransitionError` with code `materialization_retry_invalid_transition`.
Both expose `retryId`; neither includes the stored envelope. Storage failures remain distinguishable
from these domain failures.

_Current:_ storage, retry transitions and atomic completion primitives, and runtime
drain-before-intake adoption (§2.7): ticks and watchers complete rows oldest admission first
before the monitor accepts newer input.
Verified by `retry-outbox.test.ts` and `retry-lifecycle.test.ts`: due boundaries, invalid transitions,
renders that return a promise or no event, actual snapshot/deletion fault rollback, failure-text sanitization and
failed/terminal/rearmed/completed states across on-disk reopen.

Core diagnostics expose each retained row's id, status, attempt count, sanitized error and attempt
timestamps through `explainMonitor` and `doctorReport`. Queries select metadata only: captured
envelopes, source configuration, instructions and observation payloads are never reconstructed.
Errors are control-stripped and length-bounded at the read projection as well as on writes, so
legacy rows cannot bypass the diagnostic boundary. Reads do not rewrite the stored error. This is
not arbitrary secret redaction.

`explainMonitor` **MUST** include the exact workspace/monitor retry summary even when the definition
is missing, parse-invalid, duplicated, source/scope-invalid or unschedulable. Its existing definition
or scheduling failure remains the primary diagnosis. Omitted workspace defaults to `monitorsDir`,
matching tick; it never means an unscoped or NULL-workspace query.

_Current contract:_ `explainMonitor` **MUST** finish asynchronous definition discovery before
reading retry metadata and the later persisted diagnosis. Work committed on the same runtime/store
connection while discovery waits must appear in the retry summary returned after discovery, even
when a definition-error return follows. For example, a committed event prefix with a retained retry
suffix must report that suffix's count and IDs and, for a valid definition, materialization as
pending rather than successful solely because the prefix exists. Definition and scheduling failures
retain their primary diagnosis. This ordering does not provide a cross-process transactional
snapshot or change the meaning of `generatedAt` or the caller's `now`.

`doctorReport` attaches retry summaries to unambiguous parsed monitor rollups, including those with
invalid scope or schedule. A live ephemeral monitor's retained work is attributed to it in
`ephemeralMonitorWork`. Its `orphanedMonitorWork` groups the remaining obligations by monitor id:
removed/parse-failed definitions, duplicated ids and retired ephemeral monitors. Each retained
outbox appears in exactly one diagnostic location. Orphan groups contain only `monitorId`,
`monitorKind`, and `materializationRetries` (present only while the outbox holds records) and/or
`unretainedObservationLoss` (§2); they **MUST NOT** fabricate a retry summary for an empty outbox,
or current source, urgency or cadence from the captured envelope. Existing parse and duplicate diagnostics remain intact. Groups are ordered by
monitor id; each summary orders records by `(createdAt, id)` and includes exact counts and bytes.
Outbox discovery is not capped by the per-monitor 256-row limit: one full outbox cannot hide another.
Every summary excludes other workspaces and NULL-scope records unless that exact scope is requested
at the store boundary. Diagnostic reads never re-arm, discard, observe or materialize retained work.

Only `pending` and `terminal` are supported lifecycle values. If an exact-route summary encounters
an unsupported persisted status (for example `records`, `bytes`, or `blocked`), it **MUST** fail
explicitly before constructing summary data, with a bounded diagnostic that does not echo the stored
value. It **MUST NOT** skip or relabel the row or return fabricated healthy totals. The row and its
private envelope remain unchanged; this adds no lifecycle value or automatic repair behavior.

Report additions remain optional for older-daemon compatibility. _Current:_ core retry metadata
reports, CLI text/JSON rendering, and socket Date revival for explain, attached doctor summaries,
and orphan groups. The CLI projects only the documented retry metadata fields and normalizes legacy
error controls and length at its wire boundary as well as at text display. Omitted older-daemon
fields remain supported; doctor JSON uses empty summaries/groups while explain preserves omission.
Real owned-socket tests verify dates rather than inferring correctness from core Date objects.

Poll ingestion atomically admits the complete emitted span and source/notify state before Interpret. Retained rows drain before newer input (§2.7). Final crash acceptance remains separate work.

### `post_requests`

Durable recovery records for keyed posts (§7.2). The primary key is
`(workspace_path, request_key)`.

| Column           | Type          | Notes                                                          |
| ---------------- | ------------- | -------------------------------------------------------------- |
| `workspace_path` | TEXT NOT NULL | Recipient workspace, or the empty string for unscoped sessions |
| `request_key`    | TEXT NOT NULL | Request key supplied by the caller                             |
| `event_id`       | TEXT NOT NULL | ID returned for the original post                              |

### `session_event_state`

Per-session delivery tracking for each projected event. Drives the unread/claimed/acknowledged state machine (§7).

| Column                   | Type             | Notes                                                                               |
| ------------------------ | ---------------- | ----------------------------------------------------------------------------------- |
| `id`                     | TEXT PK          | ULID                                                                                |
| `session_id`             | TEXT NOT NULL    | FK to `agent_sessions.id`                                                           |
| `event_id`               | TEXT NOT NULL    | FK to `monitor_events.id`                                                           |
| `first_notified_at`      | INTEGER nullable | Permanent first-surfaced history; `NULL` = never claimed                            |
| `acknowledged_at`        | INTEGER nullable | Set by explicit ack; `NULL` = unread                                                |
| `claim_started_at_ms`    | INTEGER nullable | Durable monitor claim-cycle start in Unix milliseconds                              |
| `last_claim_at`          | INTEGER nullable | Time of most recent claim                                                           |
| `last_claim_lifecycle`   | TEXT nullable    | Lifecycle at most recent claim                                                      |
| `diff_text`              | TEXT nullable    | Per-recipient delta (G10); `NULL` ⇒ fall back to `monitor_events.diff_text`         |
| `interpret_decision`     | TEXT nullable    | Per-recipient Interpret verdict (G14); `NULL` for non-`prose`                       |
| `interpret_reason`       | TEXT nullable    | Interpret suppression/failure detail (G14)                                          |
| `interpret_digest`       | TEXT nullable    | Delivered cheap digest when verdict is `deliver` (G14)                              |
| `message_retry_ms`       | INTEGER nullable | Resurface interval in milliseconds, 0 for a one-off post, NULL for monitor events   |
| `message_max_resurfaces` | INTEGER NOT NULL | Maximum scheduled resurfaces, defaults to 0                                         |
| `message_claims`         | INTEGER NOT NULL | Committed post offers, including the initial and final offers, defaults to 0        |
| `message_due_at_ms`      | INTEGER nullable | Next offer deadline in Unix milliseconds, cleared when the final offer is committed |
| `created_at`             | INTEGER NOT NULL |                                                                                     |
| `updated_at`             | INTEGER NOT NULL |                                                                                     |

### `session_object_cursor`

The per-recipient baseline cursor (G10, [§1.1.2](#112-the-shared--per-recipient-seam)). One row per `(session_id, monitor_id, object_key, workspace_path)`: the last shaped artifact this recipient was caught up to, the anchor its per-recipient Diff spans FROM. Unique on the four key columns (`COALESCE(workspace_path, '')` collapses the global/`NULL` case). `baseline_content` is denormalized (the full artifact text) so a recipient's baseline is prune-immune. Survives daemon restart (BP1); session-keyed so isolation is structural.

| Column                      | Type             | Notes                                                 |
| --------------------------- | ---------------- | ----------------------------------------------------- |
| `id`                        | TEXT PK          | ULID                                                  |
| `session_id`                | TEXT NOT NULL    | FK to `agent_sessions.id`                             |
| `monitor_id`                | TEXT NOT NULL    |                                                       |
| `object_key`                | TEXT NOT NULL    |                                                       |
| `workspace_path`            | TEXT nullable    | `NULL` = global                                       |
| `baseline_snapshot_id`      | TEXT nullable    | The event/snapshot the baseline came from (diagnosis) |
| `baseline_content`          | TEXT NOT NULL    | Denormalized full artifact (defaults to `''`)         |
| `baseline_event_created_at` | INTEGER nullable | Baseline event's `created_at`; see below              |
| `baseline_event_sequence`   | INTEGER nullable | Baseline event's `monitor_events.sequence`; see below |
| `updated_at`                | INTEGER NOT NULL | Set on seed and on each claim-advance                 |

`baseline_event_created_at` and `baseline_event_sequence` are the stable order position (§1.1.7) of
the event the baseline came from, copied so the monotonic comparison (§1.1.2) does not need that
event row. Both are `NULL` for a cursor seeded from the state before the recipient's first projected
event. The columns are additive: opening a database whose cursor table lacks them adds them and fills
the position of each cursor whose `baseline_snapshot_id` names a retained event; any other cursor
keeps `NULL` and its next claim advances it.

Verified: `libs/core/src/storage/schema.ts` (`sessionObjectCursor`), `libs/core/src/storage/db.ts` (DDL + unique index + additive `diff_text` migration), `libs/core/src/runtime/store.ts` (`getSessionObjectCursor` / `seedSessionObjectCursor` / `advanceSessionObjectCursor`).

### `agent_sessions`

One row per known agent session. Upserted on open (via `hostSessionId` + `adapter` uniqueness).

| Column                     | Type             | Notes                                                                    |
| -------------------------- | ---------------- | ------------------------------------------------------------------------ |
| `id`                       | TEXT PK          | ULID                                                                     |
| `adapter`                  | TEXT NOT NULL    | e.g. `claude-code`                                                       |
| `host_session_id`          | TEXT NOT NULL    | Session ID from the integrating runtime                                  |
| `agent_identity`           | TEXT NOT NULL    | Human-readable agent identifier                                          |
| `role`                     | TEXT NOT NULL    | `lead \| subagent`; default `lead`                                       |
| `workspace_path`           | TEXT nullable    | `NULL` = global session                                                  |
| `hook_state_path`          | TEXT NOT NULL    | Absolute path to the hook-state JSON file                                |
| `status`                   | TEXT NOT NULL    | `active \| suspended \| dormant`                                         |
| `baseline_at`              | INTEGER NOT NULL | Session open time; used for event baseline filtering                     |
| `last_active_at`           | INTEGER NOT NULL | Updated on each `touchSession()`                                         |
| `last_recap_at`            | INTEGER nullable | Set by `updateSessionRecap()`                                            |
| `dormant_at`               | INTEGER nullable | Set when session is closed                                               |
| `created_at`               | INTEGER NOT NULL |                                                                          |
| `updated_at`               | INTEGER NOT NULL |                                                                          |
| `registration_sequence`    | INTEGER nullable | Materialization-order position reserved at first registration; see below |
| `host_process_kind`        | TEXT nullable    | `identified \| unknown`; `NULL` when no hook recorded evidence (§6.3)    |
| `host_process_pid`         | INTEGER nullable | Host process id, when `identified`                                       |
| `host_process_start_time`  | TEXT nullable    | Host start identity (same token as the process table, 008 §5)            |
| `host_process_detail`      | TEXT nullable    | Why detection abstained, when `unknown`                                  |
| `host_process_observed_at` | INTEGER nullable | When a hook last recorded the evidence (ms)                              |
| `host_process_surface`     | TEXT nullable    | Host surface that recorded the evidence (migration 7)                    |
| `suspended_at`             | INTEGER nullable | When the session was suspended for host loss, ms (migration 7)           |
| `suspension_expires_at`    | INTEGER nullable | Fixed expiry of the suspension, ms (migration 7); kept once it expires   |

`registration_sequence` is the position a session reserved in the `monitor_events` materialization
order (that table's AUTOINCREMENT counter, the counter a retry's `admissionSequence` comes from)
when it was first registered. A completed retry projects only into sessions registered before its
admission (§2.7). Resuming a session keeps the position. It is `NULL` on sessions registered before
positions were reserved; the additive migration adds the column to every released shape.

### `monitor_state`

Stores the per-monitor polling and notification state. **One row per
`(monitor_id, workspace_path)` scope** — _not_ per monitor id alone. The database
is global and the same monitor id can exist in unrelated workspaces (the
getting-started default `my-first-monitor` is the common collision), so keying
this row by id alone let one workspace's source baseline (`source_state`) leak
into another: a second project reusing the id observed `descoped`/`deleted`
changes for files that only ever existed in the first (issue #345 / #307). A
surrogate `id` PK plus a UNIQUE index on `(monitor_id, COALESCE(workspace_path, ''))`
keeps each scope single-rowed, including the global (`NULL`-workspace) scope — the
same NULL-safe pattern as `session_object_cursor`.

| Column                | Type             | Notes                                           |
| --------------------- | ---------------- | ----------------------------------------------- |
| `id`                  | TEXT PK          | ULID surrogate key                              |
| `monitor_id`          | TEXT NOT NULL    | Unique with `workspace_path`                    |
| `workspace_path`      | TEXT nullable    | `NULL` = global scope                           |
| `last_observation_at` | INTEGER nullable | Used for due-interval computation               |
| `last_fingerprint`    | TEXT nullable    | Reserved; not currently written by the runtime  |
| `source_state`        | TEXT NOT NULL    | JSON; owned by the source plugin                |
| `notify_state`        | TEXT NOT NULL    | JSON; `NotifyRuntimeState` without held batches |
| `updated_at`          | INTEGER NOT NULL |                                                 |

**Migration — one-time re-baseline (issue #345 / #307).** A `monitor_state` table
created before workspace namespacing keyed rows by `monitor_id` alone (it was the
PRIMARY KEY, with no `workspace_path` column). SQLite cannot add the surrogate
`id` PK the scoped schema needs in place, so on the first open after upgrade the
runtime **rebuilds** the table. The rebuild is _not_ a blanket drop:

- **`source_state` is reset.** The source plugin's change-detection baseline
  cannot be attributed to one workspace (several workspaces sharing one global DB
  clobbered each other on that id), so every monitor re-baselines cleanly on its
  first post-upgrade tick — a source seeing no prior state establishes a fresh
  baseline and emits no spurious created/deleted/descoped events.
- **`notify_state` is preserved, not reset.** `notify_state` is operational
  runtime state, not diagnostic: its `pendingDebounce` / `pendingRollup` batches
  hold **already-detected** observations the runtime MUST redeliver after a
  restart ([§4.4](#44-scheduled-rollup-pace-mode-current), issue #109). Dropping
  them would be silent, permanent event loss (the reset baseline never re-detects
  those changes). Each batched observation carries its monitor's `filePath`, so
  the migration derives each observation's workspace and re-inserts the batch into
  the correctly-scoped row(s), where the next tick of that workspace hydrates and
  flushes it.
- **`observation_history` is migrated additively** (see below), not reset by this
  drop: its `workspace_path` column is added in place and legacy rows keep `NULL`.

This is a documented one-time transition, not a per-tick behavior.

### `observation_history`

An audit trail of each due monitor's outcome per tick. For every evaluated monitor the runtime writes a row with `monitorId`, `sourceName`, `observationData`, and `result`.

A result carrying `failure` (003 §2.9) is admitted like any other, but its batch row is `errored`, with `observationData` `{ error, observed, emitted }` (plus `notRetainedCount`, `notHeld` and the throttle fields as below), whatever the span emitted. `emitted` includes the events of retries the same tick drained (§2.7), which get no row of their own. It is written after the rows for the span's materialization failures, so it stays the newest. A batch row for a usable result from a nonzero exit (003 §11.5) also carries `exitCode`. A run cancelled by shutdown (003 §2.9) writes no outcome row. Where a rule reads a later `triggered` row as superseding a drop (§2), an `errored` row with `emitted` above zero counts too.

The `result` values are:

- `triggered` — ≥1 event was emitted (including a tick that flushes a previously-held debounce batch even when it returned no new observations, and a tick whose retained-work drain completed retries, whose events count in `emitted`; see §2.7 **History**). `observationData` is `{ observed, emitted }`, plus `sourceOutcome` (`no-files-matched` or `rebaselined`) when the source returned no observations and reported that outcome on a tick whose events came from retained or held work, plus `notRetainedCount` (a positive integer) when the span dropped observations the outbox could not retain (§2), and `notHeld` (a positive integer) when a hold refused some of the span's observations (§4.7).
- `suppressed` — observations were returned but none emitted this tick (throttled or held in a debounce batch). `observationData` is `{ observed, emitted }`, plus `throttleDiscarded` and `throttleSuppressFor` when a throttle cooldown discarded observations (§4.2; a `triggered` row of the same tick carries them too), plus `notHeld: <n>` when a hold refused some of the observations (§4.7). Refused observations count in `observed`, carry their own `errored` drop rows, and are not what makes the span `suppressed`; a span whose only observations were refused writes no batch row. `notHeld` stays separate from `notRetainedCount` (§4.7), but either one marks a span that dropped observations, so its row supersedes no drop (§2).
- `no-change` — the source returned no observations and signalled no special outcome. `observationData` is `{ observed: 0, emitted: 0 }`.
- `no-files-matched` — the source returned zero observations and signalled that its file-system scope matched zero files. This is distinct from `no-change` because no watched target was actually observed. `observationData` is `{ observed: 0, emitted: 0 }`.
- `errored` — a failure occurred and was **isolated** so the tick (or watcher) continued. Three sub-cases:
  - `observe()` threw or rejected in the tick loop: `ingest()` was never called, so the monitor's persisted `sourceState` is left exactly as it was and no subsequent delta is dropped. Held notify work that comes due still flushes (§2.6; never ahead of retained work, §2.7); its `triggered` row is written first, so this `errored` row stays the newest.
  - A dispatched observation failed to materialize. The same rows are written whether the span
    came from `ingest()` (tick or watch path) or from the held-work flush
    (`flushHeldNotifyWork()`, §2.6, §4.4). The outcome depends on the failure kind (ordered retry suffix and
    admission-unit rules: §2):
    - _Savepoint-local failure_ (e.g. `RAISE(ABORT)` on an event, projection/cursor or snapshot
      write): that envelope's own materialization rolls back, the earlier committed prefix stays,
      and the failed envelope plus every later sibling are queued, in order, as retries.
      `emittedEventIds` reflects only durably committed events. `finishMaterializationSpan()`
      writes one `errored` row for the failed envelope after the span commits; the deferred later
      siblings get none.
    - _Savepoint-local failure the outbox cannot retain_ (its whole ordered suffix exceeds the
      outbox's remaining capacity or is not serializable for it; §2 "Admission outcomes when the
      outbox cannot retain a suffix"): nothing is queued for that failure. `admitSpan()` writes
      its `errored` row **inside** the admission transaction, with an error ending in
      `Not retained for retry: <reason>`. That row is the observation's durable outcome, not a
      best-effort audit. Later siblings keep materializing and the source baseline advances. Its
      `observationData` is `{ error, notRetained: true, position, spanSize, objectKey?, title? }`:
      `position` is the observation's 1-based place among the `spanSize` observations the span
      dispatched, and `objectKey`/`title` are copied only when they are strings. The payload is
      never copied. Every text field gets the retry-error safe-text rule: C0, DEL, C1, U+2028 and
      U+2029 become spaces, and each field is capped at 1,024 characters. `error` shortens the
      materialization error, not the reason, to fit. If every observation of the span was
      dropped, no batch row is written (as for any span that emitted nothing and failed). Two
      internal columns, never part of `observationData`, mark the row as a drop and say what
      supersedes it (§2): `unretained_object_key` holds the raw `objectKey` (NULL when it was not
      a string), and `unretained_event_watermark` holds the high-water mark of the
      `monitor_events` materialization order (its AUTOINCREMENT counter, including positions
      reserved by queued retries) when the row was written. The row stays outstanding until
      superseded; it is never deleted or rewritten.
    - _Transaction-wide failure_ (`RAISE(ROLLBACK)`): the whole span rolls back, prefix included,
      and nothing is queued. The source baseline does not advance. The single `errored` row comes
      from `tick()`'s ingest-error catch; on the watch path it comes from `consumeWatch()`'s outer
      catch, which also ends that watcher. On the not-due flush it comes from the tick's
      monitor-local flush catch, which reports the original native error (not a follow-on
      `COMMIT` failure) and lets healthy siblings continue. The window stays held because its
      `pendingRollup` clear rolled back too.

  - A debounce or rollup hold refused an observation because it cannot be serialized (§4.7): one
    row per refused observation, written **inside** the span's admission transaction, before the
    batch row. It commits with the state that advances the baseline past the observation, and a
    span that rolls back takes the row with it. It is a drop (§2), written by the same function as
    an unretained one, so it carries the same `unretained_object_key` and
    `unretained_event_watermark` columns and stays outstanding until superseded. Its
    `observationData` is `{ error, holdRefused: true, objectKey?, title? }`: `error` is the
    refusal's whole message, and `objectKey`/`title` follow the safe-text rule above. It has no
    `position` or `spanSize`, since a refused observation was never dispatched. The span's other
    observations are held, emitted or dropped as usual.

  In every other case `observationData` is `{ error: "<message>" }`. Except for the unretained-suffix
  and hold-refusal rows, which commit with the span, the audit write is best-effort: a `recordObservationHistory`
  failure is swallowed so a failing audit row can never re-abort the tick.

  An unavailable `incoming-changes` repository/ref uses this existing source-error path (003 §6.5,
  decision #555, Refs #305). Source state, notify state and `lastObservationAt` remain unchanged,
  including across reopening the store, except that held notify work still flushes on its own
  timing (§2.6). Once due, rejection is retried on each daemon tick; #559 tracks that retry cost.
  Other monitors continue, and already-materialized events remain deliverable.

- `rebaselined` — the source advanced its persisted baseline to the current point but could not compute a delta (e.g. a force-pushed or gc'd prior ref). The source returned zero observations and set `ObservationResult.outcome: 'rebaselined'`; the runtime maps this to `rebaselined` rather than `no-change`. The runtime enforces the zero-observation invariant: `rebaselined` is recorded **only** when the tick emitted nothing **and** returned zero observations — if a source sets the diagnostic while also returning observations (which are then held/suppressed), the tick is recorded as `suppressed`, not `rebaselined`. This outcome is distinct from `no-change` (genuinely nothing changed) and from `errored` (the source threw). `observationData` is `{ observed: 0, emitted: 0 }`.

_current_. Per-monitor isolation and the `errored` outcome are guaranteed by the runtime for both the tick loop and the watch path (issue #46). The `rebaselined` and `no-files-matched` outcomes are supported via the optional `ObservationResult.outcome` diagnostic field (issues #56 and #193). Verified: `RuntimeStore.recordObservationHistory` / `listObservationHistory`, written from `service.ts` `tick()` (observe-error and ingest-error catches), `admitSpan()` (in-transaction `errored` rows for unretained failures), `ingest()`'s admission transaction (hold-refusal rows, §4.7, written by `admitSpan()` through the same loss-recording function as unretained rows), `finishMaterializationSpan()` (per-failure `errored` rows and `sourceOutcome` classification), the not-due rollup flush catch, and `consumeWatch()`'s outer catch (which also ends the watcher). Read via `agentmonitors monitor history` ([005 §6](./005-cli-reference.md)).

An observation tick always runs for one concrete workspace, so each row records
its `workspace_path`. Workspace-scoped readers (`monitor explain`, `doctor`, and
`monitor history --workspace`) filter by exact workspace so a same-id monitor in
another workspace cannot leak its audit trail here (issue #345 / #307); an
unscoped `monitor history` still tails across all workspaces. Rows written before
the `workspace_path` column existed keep `NULL` and fall out of any
workspace-scoped query (a soft one-time reset consistent with the `monitor_state`
re-baseline above).

| Column             | Type             | Notes                                                                                |
| ------------------ | ---------------- | ------------------------------------------------------------------------------------ |
| `id`               | TEXT PK          | ULID                                                                                 |
| `monitor_id`       | TEXT NOT NULL    |                                                                                      |
| `workspace_path`   | TEXT nullable    | Observing workspace; `NULL` on pre-namespacing legacy rows                           |
| `source_name`      | TEXT NOT NULL    |                                                                                      |
| `observation_data` | TEXT NOT NULL    | JSON                                                                                 |
| `result`           | TEXT NOT NULL    | `triggered \| suppressed \| no-change \| no-files-matched \| errored \| rebaselined` |
| `created_at`       | INTEGER NOT NULL |                                                                                      |

Verified: `libs/core/src/storage/schema.ts` lines 104–113; `libs/core/src/storage/db.ts` lines 98–107; `libs/core/src/runtime/service.ts` `tick()` catch blocks (including the not-due rollup flush catch), `admitSpan()` unretained-failure rows, `finishMaterializationSpan()` failure rows and result classification, and `consumeWatch()`'s outer catch block.

### `verify_artifacts`

Durable verify-artifact ownership (§2.8). One row per `verify --use-workspace-daemon` run that
registered its scratch artifact; retained without expiry. Created by an additive migration
(`CREATE TABLE IF NOT EXISTS`), so every released database shape opens unchanged.

| Column                 | Type             | Notes                                                       |
| ---------------------- | ---------------- | ----------------------------------------------------------- |
| `run_id`               | TEXT PK          | The run's 12-hex-digit token, also embedded in `object_key` |
| `owner_session_id`     | TEXT NOT NULL    | The run's throwaway lead session                            |
| `workspace_path`       | TEXT NOT NULL    |                                                             |
| `monitor_id`           | TEXT NOT NULL    | The verified monitor; the filter is scoped to it            |
| `object_key`           | TEXT NOT NULL    | Exact scratch path                                          |
| `registered_at`        | INTEGER NOT NULL |                                                             |
| `cleanup_requested_at` | INTEGER nullable | First time cleanup authority was recorded; never cleared    |
| `cleanup_cause`        | TEXT nullable    | `owner-request \| owner-inactive`                           |

Indexes: unique `idx_verify_artifacts_object (workspace_path, monitor_id, object_key)` (the filter
lookup, and refusal of a key owned by another run); partial
`idx_verify_artifacts_awaiting_cleanup (workspace_path, owner_session_id) WHERE cleanup_requested_at IS NULL`
(per-tick reconciliation reads only records still awaiting cleanup).

### External ingress receipts

> **Status: current schema and store operations.** The store writes receipts and sequence marks via
> §2.6.1 and reads them via §2.6.2. Observation mapping and ingestion are target behavior.

Migration 4 MUST create both tables and their unique indexes in the transaction that records
version 4 (§3.2). New databases run it after migrations 1, 2, and 3. Version-3 databases gain empty
tables and retain their existing rows and schema objects, including the inbox archive and command
journal. If creating either table or index fails, the entire migration rolls back. For example, a
name collision with the sequence-key index leaves the ledger at version 3 without either receipt
table.

The tables hold external-event idempotency and ordering state independently of source checkpoints.
They add no columns to `monitor_state` and have no foreign keys or triggers linking to it.

#### `external_event_receipts`

One compact receipt per decided upstream event, including new events recorded as stale. The
receipt retains identity, ordering, and outcome for replays. Producer `scope`, `state`, and
`resumeToken` are absent. Compact receipt lookup matches both `workspace_identity` and `id`
(§2.6.2).

| Column               | Type             | Notes                                                   |
| -------------------- | ---------------- | ------------------------------------------------------- |
| `id`                 | TEXT PK NOT NULL | ULID                                                    |
| `workspace_identity` | TEXT NOT NULL    | Canonical workspace identity                            |
| `monitor_id`         | TEXT NOT NULL    | Envelope `monitorId`                                    |
| `source`             | TEXT NOT NULL    | Envelope `source`                                       |
| `upstream_event_id`  | TEXT NOT NULL    | Envelope `upstreamEventId`                              |
| `semantic_hash`      | TEXT NOT NULL    | Semantic SHA-256 (§2.6)                                 |
| `object_id`          | TEXT NOT NULL    | Envelope `objectId`                                     |
| `object_sequence`    | INTEGER NOT NULL | Envelope `objectSequence`                               |
| `event_kind`         | TEXT NOT NULL    | Envelope `eventKind`                                    |
| `change_kind`        | TEXT NOT NULL    | `created \| modified \| deleted \| descoped`            |
| `occurred_at`        | TEXT NOT NULL    | The envelope's RFC 3339 text, unchanged                 |
| `outcome`            | TEXT NOT NULL    | `materialized \| held \| suppressed \| stale \| failed` |
| `event_ids`          | TEXT NOT NULL    | JSON array of materialized event IDs, defaults to `[]`  |
| `attempt_count`      | INTEGER NOT NULL | Defaults to `0`                                         |
| `last_error`         | TEXT nullable    |                                                         |
| `next_attempt_at`    | INTEGER nullable | Epoch seconds                                           |
| `accepted_at`        | INTEGER NOT NULL | Epoch seconds                                           |
| `materialized_at`    | INTEGER nullable | Epoch seconds                                           |
| `updated_at`         | INTEGER NOT NULL | Epoch seconds                                           |

The unique index `idx_external_event_receipt_key` covers
`(workspace_identity, monitor_id, source, upstream_event_id)`. Two workspaces can each hold
a receipt for the same monitor, source, and upstream event ID.

#### `external_object_sequences`

One high-water mark for the highest accepted producer sequence for an external object. The receipt
operation reserves it before durable work and only raises it (§2.6.1). Each exact workspace,
monitor, source, and object scope advances independently. The sequence query matches all four
dimensions and checks the referenced receipt (§2.6.2).

| Column               | Type             | Notes                                  |
| -------------------- | ---------------- | -------------------------------------- |
| `id`                 | TEXT PK NOT NULL | ULID                                   |
| `workspace_identity` | TEXT NOT NULL    | Canonical workspace identity           |
| `monitor_id`         | TEXT NOT NULL    | Envelope `monitorId`                   |
| `source`             | TEXT NOT NULL    | Envelope `source`                      |
| `object_id`          | TEXT NOT NULL    | Envelope `objectId`                    |
| `highest_sequence`   | INTEGER NOT NULL |                                        |
| `receipt_id`         | TEXT NOT NULL    | ULID of the receipt that set this mark |
| `upstream_event_id`  | TEXT NOT NULL    | That receipt's upstream event ID       |
| `updated_at`         | INTEGER NOT NULL | Epoch seconds                          |

The unique index `idx_external_object_sequence_key` covers
`(workspace_identity, monitor_id, source, object_id)`.

Verified by `libs/core/src/storage/db.migration.test.ts` and
`libs/core/src/external-ingress/schema.test.ts` (004 §2.15).

## 16. External JSON foundation

**Current JSON contract.** `libs/core/src/external-ingress/json.ts` validates and
canonically encodes external plain JSON data. The package root publishes JSON value types
needed by the envelope state in §2.6. Canonical encoding, the assertion helper and
traversal machinery remain internal; the validator returns canonical JSON and the
identity helpers expose the semantic operations.
It is independent of `runtime/retry-envelope.ts`: retained retries continue to use
`serializeRetryEnvelope` / `deserializeRetryEnvelope`, including their typed
`observedAt` Date. External JSON permits no Date values.

The input domain is primitives, ordinary records with `Object.prototype` or a
null prototype, and dense ordinary arrays. The following tested built-in families
are refused even after replacing their prototype with either accepted record
prototype. This is a stated refusal list, not a proof that all hidden state can be
detected. Probes are captured at module load and assume unmodified runtime
built-ins, including `Object.prototype`, at that point.

For **every input**, inside or outside the plain-data domain, validation and
encoding MUST NOT run caller code: getters, setters, `toJSON`, proxy traps or
inherited accessors. Changes to any built-in prototype after module load MUST
neither run code nor change a result. Internal traversal uses indexed reads,
captured functions invoked without mutable call/apply protocols, and own-data
buffers independent of inherited numeric setters, iterators and array species.
Sorting and joining use captured methods on dense null-prototype buffers.

A brand probe's not-a-member path MUST NOT construct an error in Node JavaScript
internals. Even captured methods can invoke inherited numeric setters while
constructing such an error. Only native wrong-receiver exceptions or hook-free
boolean slot/private-brand checks meet this boundary.

| Refused family                                                                                                     | Captured check                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All proxies, including revoked proxies                                                                             | `util.types.isProxy`, before reflection                                                                                                                                                |
| Date, RegExp, Map, Set, WeakMap, WeakSet                                                                           | Corresponding native `util.types.is*` slot predicates                                                                                                                                  |
| Boxed primitives                                                                                                   | `util.types.isBoxedPrimitive`                                                                                                                                                          |
| ArrayBuffer/SharedArrayBuffer, typed arrays/DataView (including Buffer)                                            | `util.types.isAnyArrayBuffer` / `isArrayBufferView`                                                                                                                                    |
| Promise, native errors, Map/Set iterators, generator objects, arguments, module namespaces, native external values | Corresponding native `util.types.is*` slot predicates                                                                                                                                  |
| KeyObject and CryptoKey                                                                                            | Own-symbol refusal on symbol-backed runtimes; captured private/native `util.types.isKeyObject` / `isCryptoKey` after full record descriptor/child validation on private-brand runtimes |
| WeakRef                                                                                                            | Captured `WeakRef.prototype.deref`                                                                                                                                                     |
| FinalizationRegistry                                                                                               | Captured `unregister` with a fresh unregistered token                                                                                                                                  |
| Intl Collator, PluralRules, RelativeTimeFormat, ListFormat, DisplayNames, Segmenter, DurationFormat                | Captured `resolvedOptions`                                                                                                                                                             |
| Intl DateTimeFormat / NumberFormat                                                                                 | Captured `formatToParts(0)`, avoiding legacy receiver unwrapping                                                                                                                       |
| Intl Locale                                                                                                        | Captured `toString`                                                                                                                                                                    |
| Intl Segments                                                                                                      | Captured `containing(0)`, without advancing any cursor                                                                                                                                 |

Probes MUST NOT run caller code or mutate receiver state. A swallowed probe
exception MUST mean a missing native slot or private field: a genuine supported
member must not throw from caller hooks and then pass as an ordinary record.
WeakRef dereferencing retains its target for the current job; it does not alter
the receiver.

Descriptor fields MUST be read only as own fields, using a captured
`Object.hasOwn` check. In particular, inherited `value` cannot make an accessor
look like a data property. Post-load `Object.prototype` data properties or getters
for `value`, `enumerable`, `get` or `set` MUST NOT change validation or run hooks.
Record and array accessors report `Accessor or hidden property.`.

The deterministic first-violation order is: depth-bound configuration and scalar
checks; proxy refusal; exact prototype identity; native/read-only intrinsic brands;
ancestor-cycle refusal; then own keys, descriptors and children in own-key order
(array length/indices for arrays). A genuine secret key created at module load
selects the crypto representation without consulting caller input. On symbol-backed
Node 24, genuine keys carry own symbols and MUST be refused at the own-symbol gate.
The property-reading `isKeyObject` / `isCryptoKey` wrappers MUST NOT run there:
post-load `Object.prototype` symbol getters could otherwise run on ordinary records.
On private-brand Node 24, captured crypto predicates read no receiver properties
and MUST run after all of that record's descriptors and children pass, before
canonical sorting. Both paths preserve first-invalid-member refusal before later
sibling descriptors or children are inspected. For example, a genuine KeyObject
with `Object.prototype` and a first enumerable child of `NaN` reports
`Invalid JSON number.`; a first enumerable accessor reports
`Accessor or hidden property.` without calling it, before either crypto refusal.
The JSON tests pin these outcomes through both entry points and require zero
inherited crypto-symbol getter calls where those symbols exist.

Any other object whose state is not held in its own enumerable data properties is
outside the input domain. Callers MUST NOT pass it; the module makes no claim to
detect it. **Non-exhaustive tested examples** that remain unrefused after prototype
replacement include array/string/RegExp-string iterators, iterator helpers and
wrappers, Intl SegmentIterator, URL, URLSearchParams, Headers, FormData, Request,
Response and AbortController.
These are examples of unsupported inputs, not claims that no suitable detector
could exist.
No URL or URLSearchParams probe is invoked. URLSearchParams' size getter constructs
`ERR_INVALID_THIS` in Node JavaScript for a plain record or array; its error
constructor's internal array writes can invoke inherited numeric setters. Both
URL families remain outside the domain rather than weakening the no-caller-code
rule or depending on a particular wrong-receiver implementation.
Headers' inspector builds an ordinary presentation object by assigning header
names, which can invoke inherited setters even with null-prototype inspection
options. Public Headers methods require Web IDL prototype identity, while direct
private-field helpers are not exported. No captured Headers inspector is invoked;
Headers therefore remains outside the domain after accepted prototype replacement.
FormData's inspector can call a stored array's own `push` method and mutate that
stored value: its API permits arrays with `File.prototype`, and duplicate field
names take that path even with negative inspection depth. It therefore fails the probe
contract. The tested Request/Response methods require Web IDL prototype identity
and their inspectors read receiver properties; the AbortController signal getter lazily
creates state and its inspector reads a receiver property. These candidates do
not meet this module's hook-free, non-mutating probe contract.

Arrays MUST be dense ordinary arrays with exactly `Array.prototype`, enumerable
data elements, and no own properties other than their indices and built-in data
`length`. Frozen arrays are allowed. Sparse, subclassed, custom-prototype and typed
arrays are refused. Ordinary array `length` cannot be an accessor; proxy simulations
are refused before any trap runs. Accessors, hidden or symbol properties,
undefined, functions, symbols, bigint, non-finite numbers, unsafe integers,
non-plain prototypes and all proxies (including revoked ones) MUST be rejected
without calling accessors, proxy traps or custom serialization hooks.

The caller selects inclusive container depth through
`assertExternalJsonValue(value, initialDepth, maxDepth)`. Both bounds MUST be
nonnegative safe integers with `initialDepth <= maxDepth <= 512`. Larger
configurations MUST throw `TypeError` before inspecting the value. This supported
maximum bounds recursive traversal; a 100,000-container input with maximum
99,999 is an invalid configuration, rather than an accepted traversal that can
exhaust the stack. The root container
uses `initialDepth`; each child container adds one. Scalars consume no container
level, so `{ child: { value: true } }` is accepted at initial depth 1 and maximum
2, but `{ child: { child: {} } }` is refused. `canonicalJsonStringify` starts at
0 with maximum 512 (513 containers). This preserves callers that count a state
root as depth 1 and set maximum 32.

Object keys MUST sort recursively by UTF-16 order; array order MUST remain
unchanged. Numbers MUST be finite and integer-valued numbers MUST be safe
integers regardless of source notation: `1e21` and `-1.5e300` are refused as unsafe
integers, while the fractions `1e-7` and `5e-324` encode as `1e-7` and `5e-324`.
Negative zero canonicalizes to `0`. Strings use JSON escaping: quotes
and backslashes are escaped, U+0000–U+001F use their short escapes or lowercase
`\uXXXX` escapes, and U+007F, non-ASCII characters and paired astral characters
remain literal. Lone surrogate code units MUST use lowercase `\uXXXX` escapes
(for example, a lone high surrogate U+D800 encodes as `"\ud800"`), so parsing
returns the same JavaScript string without replacing a code unit. Cycles MUST be refused; a shared
acyclic child is serialized by value for each occurrence. Validation MUST stop
at the first invalid member in own-key order before reading later descriptors
or traversing later child values. It enumerates each container's own keys once;
that enumeration costs the container's width. Accepted object entries are sorted
only after encoding their children, at O(k log k) for k accepted keys.

Validation: `libs/core/src/external-ingress/json.test.ts` covers descriptor and
proxy non-execution, the array policy, exact and excessive object/array depth
(including nonzero initial depth), invalid bounds, cycles/shared children,
equivalence tables, deterministic generated key permutations, and early refusal
in large inputs. Intrinsic replacement-prototype matrices, the supported maximum,
100,000-container configuration refusals and hand-written numeric/string byte
vectors also enforce this boundary. Retained-retry, polled-source and watched-source suites continue
to validate their existing independent contracts.

### 16.1 Versioned external envelopes (_current admission; target ingestion_)

`validateExternalEventEnvelope` admits only the complete
`agentmonitors.external-event.v1` field set. Unknown fields, including instructions,
urgency, notify policy and local filesystem paths, MUST be refused. The package-root
validator exposes admission. Migration 4 installs the receipt schema (§15), and the store receipt
operation (§2.6.1) and queries (§2.6.2) are current. Ingestion and routing remain target behavior.

The validator MUST preflight encoded size before canonical JSON validation,
normalization or fingerprinting. Its descriptor walk counts exact escaped UTF-8
bytes without building escaped strings, refuses proxies/accessors without invoking
them, and stops before visiting the next member once the budget is exceeded.
Shared acyclic children count on every occurrence: a 32-level shared-child DAG
MUST be refused within the byte budget rather than expanded exponentially.
As in §16, native own-key enumeration costs the container's width; descriptor and
child traversal, string scanning, canonical output allocation and sorting are
limited by admitted bytes. String length plus its quotes is checked before any
code-unit read, preventing a rejected rope from flattening beyond the byte bound.
Field UTF-8 checks also reject from length before measuring bytes. Array length
can be refused before key enumeration. Captured module-load intrinsics and
indexed own-data reads apply §16's no-caller-code and post-load prototype
independence guarantees to byte counting, semantic field validation and refusal.
Resource refusals are classified by private identity without reading the thrown
value or consulting error constructors or prototype membership hooks.
After encoding, a separate UTF-8 measurement of the actual canonical output MUST
refuse an envelope over 262,144 bytes before normalization. This final check
protects against a counting defect; preflight remains the primary resource bound.
The preflight does not replace §16's JSON domain and prototype policies; only an
input admitted by both boundaries can be normalized. Envelope admission additionally
refuses own `__proto__` keys anywhere in scope/state after normalization; the general JSON
encoder retains those keys as data. RFC 3339 leap-second spellings are valid at any UTC
month end, including equivalent numeric-offset spellings; no announcement table is required.

Limits are inclusive: envelope 262,144 canonical UTF-8 bytes; each of `monitorId`,
`source`, `upstreamEventId`, `objectId` and `eventKind` 512 UTF-8 bytes; resume token
2,048 UTF-8 bytes; scope 32 keys and 32,768 canonical UTF-8 bytes, with 64 UTF-8
bytes per key, 16 values per key and 512 UTF-8 bytes per value; state 32 container
levels with its root at level 1. Scalars consume no depth. Every byte, cardinality
and depth overrun MUST return permanent `payload_too_large`. Malformed values
return permanent `invalid_envelope`; an unknown string schema returns permanent
`unsupported_schema`. Diagnostics MUST NOT echo producer data. Structural checks
may reject malformed data before another independent limit is reached.

These semantic bounds are independent of `apps/cli/src/input-limits.ts`: its 1 MiB
request framing budget and collection/value-depth policies cover all daemon control
requests and decoded request wrappers. Reusing them here would change envelope
compatibility and make core depend on its host. No second daemon transport bound
is introduced. Future transport integration must honor both boundaries.

Equivalent object-key orderings MUST return identical normalized values and
canonical JSON bytes on repeated runs. Hashing those bytes is deterministic; this
admission layer does not itself fingerprint or persist receipts. The public identity
helper in §2.6 composes canonical encoding with the closed v1 semantic field set.

Validation: `external-ingress/contract.test.ts` pins every exact/+1 boundary,
ASCII and multibyte field sizes, escaped canonical bytes, object/array/alternating
depth, authority refusal, repeated canonical equivalence, inherited JSON policies,
and counter/encoder-spy early stops for oversized strings and wide values.
Isolated child processes cap rope-allocation and shared-child DAG regressions,
and exercise prototype replacements after import. The complete limits table and
boundary inputs are pinned to specification numbers independently of the code;
multibyte array values and canonical scope bytes include exact-limit acceptance.
Canonical scope boundaries cover short and control escapes independently of the
larger envelope bound. Refusal cases replace error constructors and error
membership hooks after import and require zero calls with unchanged error codes.
An injected undercount exercises the final output-size check.
Each catch site also contains a foreign value thrown from a descriptor intrinsic
installed before import: a counting proxy, an ordinary object with counting
coercion and inspection getters, and a native stack-overflow `RangeError` each
yield `invalid_envelope` without escaping, output or inspection of the thrown value.
