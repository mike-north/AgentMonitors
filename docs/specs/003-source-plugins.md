# 003 — Source Plugins

> **Status:** Draft
> **Depends on:** [000-principles.md](./000-principles.md), [001-monitor-definition.md](./001-monitor-definition.md), [002-runtime-delivery.md](./002-runtime-delivery.md)
> **Covers:** source contract, bundled sources, current limitations, plugin-discovery notes, and target change-detection capabilities

## 1. Overview

This document specifies the contract implemented by observation source plugins and the current behavior of the bundled sources: `file-fingerprint`, `api-poll`, `command-poll`, `schedule`, `incoming-changes`. The runtime depends on sources to detect change, but the runtime owns scheduling, notify dispatch, and delivery timing (PP3).

Section §13 (the cursor protocol) remains a normative **target** rule that is not yet implemented; it moves to current status, with `verified:` references, when it ships. §2.5 (snapshots-not-diffs) and §2.6 (composite observation) have shipped and are now **current** behavior (verified below in each section). §11 (`command-poll`) and §12 (keyed-collection change detection) have shipped and are now **current** behavior (verified: `plugins/source-command-poll/src/index.ts`, `plugins/source-command-poll/src/index.test.ts`; the shared helper `libs/core/src/observation/keyed-collection.ts` with `libs/core/src/observation/keyed-collection.test.ts`, consumed by both `plugins/source-api-poll/src/index.ts` and `plugins/source-command-poll/src/index.ts`).

### Principles Satisfied

| Section                 | Principles         |
| ----------------------- | ------------------ |
| Source contract         | PP3, PP6, AP4, NP4 |
| Bundled source behavior | PP6, PP7, BP3      |
| Plugin-management notes | NP3                |

## 2. Source Contract

Every source plugin **MUST** implement the `ObservationSource` interface. The required members
are `name`, `scopeSchema`, and `observe(config, context)`. A source **MAY** also declare
`defaultPollMs`, `stateful`, and `watch(config, context)`. A plugin with a pull-driven watcher opts in by
declaring `watchMode: 'pull'` and **MUST** limit target acquisition to iterator pulls.
A source that omits `watchMode` or declares `watchMode: 'push'` can manage its own subscription
and yield batches as they arrive.
Both modes **MUST** stop promptly on abort. The runtime drives `observe()` on the tick loop for
sources without `watch()` (NP4, 002 §2.3). No bundled source implements `watch()` today.

### 2.1 TypeScript types

A third-party plugin author implements the `ObservationSource` interface and uses the supporting types `ObservationContext`, `ObservationResult`, `Observation`, and `JsonSchema`. All five are exported from `@agentmonitors/core` (verified: `libs/core/src/index.ts` lines 39–45).

```typescript
import type {
  JsonSchema,
  Observation,
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '@agentmonitors/core';
```

The interface definition (verified: `libs/core/src/observation/types.ts`):

| Member                           | Kind                               | Required | Description                                                                                                                                  |
| -------------------------------- | ---------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                           | `readonly string`                  | Yes      | Unique kebab-case plugin name. Matches `watch.type` in `MONITOR.md`.                                                                         |
| `scopeSchema`                    | `readonly JsonSchema`              | Yes      | JSON Schema fragment describing this source's per-source config (the `watch:` block minus `type`).                                           |
| `defaultPollMs`                  | `readonly number?`                 | No       | Finite, positive interval rounded up to whole milliseconds. Five-minute fallback (002 §2.1).                                                 |
| `stateful`                       | `readonly boolean?`                | No       | If `true`, the first successful call establishes a baseline (PP6). Defaults to `false` when absent.                                          |
| `observe(config, context)`       | `Promise<ObservationResult>`       | Yes      | One-shot observation: check for changes and return any observations.                                                                         |
| `watchMode`                      | `readonly ('pull' \| 'push')?`     | No       | Chooses pull-driven watching or a push subscription. Defaults to push.                                                                       |
| `watch?(config, context)`        | `AsyncIterable<ObservationResult>` | No       | Supplies finite batches through runtime-paced pulls or a source-managed subscription. Stops on `context.signal` abort.                       |
| `describeHealth?(config, state)` | `SourceHealthProblem?`             | No       | Judges the latest observation from the source's own persisted state, for `doctor` ([§2.9](#29-execution-reports-and-source-health-current)). |

`JsonSchema` is typed as `Record<string, unknown>`, making it a plain object describing a JSON Schema fragment.

> **Naming note ("scope" vs `watch:`).** The TypeScript contract and core helpers retain the
> historical **scope** wording — `scopeSchema`, `validateScope` — from before the authoring surface
> migrated to `watch: { type, … }`. The two describe the same thing: "scope" in code refers to the
> per-source configuration that authors now write flat inside the `watch:` block alongside `type`,
> and `name` is the value authors reference as `watch.type`. Plugin authors reading the `verified:`
> sources should translate accordingly; renaming the code identifiers is deliberately out of scope
> here (it would be a breaking public-API change for plugin authors).

### 2.2 Observation context

`observe()` receives `config` (the source-specific monitor scope as `Record<string, unknown>`) and `context` of type `ObservationContext`:

- `context.previousState?: unknown` — persisted state from the previous observation cycle, if any.
- `context.now: Date` — timestamp supplied by the runtime.
- `context.workspacePath?: string` — runtime workspace/config root for project monitor evaluation.
  File-system-oriented sources use this to resolve project-relative scope without depending on the
  daemon process cwd. For user-level monitors using absolute or home-relative globs,
  `workspacePath` is `null`; the source MUST NOT use the daemon process `cwd` as a fallback for
  glob resolution. The full sigil-based glob scope rules are in [§3.5](#35-glob-scope-resolution-sigil-based-syntax-for-user-level-monitors-target).
- `context.signal?: AbortSignal` — supplied to `watch()` only; the runtime aborts it to tear the watcher down (daemon shutdown, monitor removal). A `watch()` implementation **SHOULD** stop yielding and release resources when it fires. Unused by `observe()`.

### 2.3 Observation result

`observe()` returns and `watch()` yields an `ObservationResult`:

- `observations: Observation[]` — zero or more source observations.
- `nextState?: unknown` — optional source-owned restart state committed with this finite batch. Omitted/undefined preserves the prior baseline; null resets to the existing empty-state representation `{}`.
- `outcome?: "rebaselined" | "no-files-matched"` — optional diagnostic for a zero-observation run
  that is meaningfully different from ordinary `no-change`. The runtime records it in
  `observation_history` only when the source returned zero observations and emitted nothing.
- `execution?: ObservationExecution` — optional report of a one-shot run behind this result, shown
  by `monitor test`. Only a failed run's `exitCode` is persisted, on the history row, when `failure`
  is unset ([§2.9](#29-execution-reports-and-source-health-current)).
- `failure?: string` — set when the run failed although the source still returns a result. The
  runtime admits the observations and `nextState` as usual and records the run as `errored` with
  this message ([002 §15](./002-runtime-delivery.md#15-persistence-schema-appendix)). It MUST NOT
  contain `env` values or command output.

Each `Observation` **MAY** include the following fields (verified: `libs/core/src/observation/types.ts`):

| Field          | Type                                  | Description                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`        | `string`                              | **Required.** The source's own headline. NOT necessarily the delivered event title: the runtime uses the monitor's authored `name` when it has one and falls back to this ([002 §5.4](./002-runtime-delivery.md#54-event-title)). Write it to read well as that fallback. |
| `body`         | `string?`                             | Optional body/description.                                                                                                                                                                                                                                                |
| `summary`      | `string?`                             | Optional short per-object text. This is the DETAIL LINE both injecting transports render beneath the title ([006 §4.2.1](./006-agent-integration.md)), so for a named monitor it — not `title` — names the object that moved.                                             |
| `payload`      | `unknown?`                            | Raw source payload, preserved for later querying.                                                                                                                                                                                                                         |
| `snapshotText` | `string?`                             | Optional textual snapshot for diffing and timeline views.                                                                                                                                                                                                                 |
| `objectKey`    | `string?`                             | Source-defined stable object identity (e.g., a PR number, file path, URL).                                                                                                                                                                                                |
| `queryScope`   | `Record<string, string \| string[]>?` | Source-defined query metadata used for read-time scoping.                                                                                                                                                                                                                 |
| `changeKind`   | `ChangeKind?`                         | The lifecycle transition this observation reports (see below).                                                                                                                                                                                                            |
| `salience`     | `Urgency?`                            | Source-classified per-observation salience (`low` \| `normal` \| `high`).                                                                                                                                                                                                 |
| `health`       | `'failing' \| 'recovered'?`           | Set when the observation reports the source's own health instead of content (§11.5). The runtime does not shape or gate it ([002 §1.1.6](./002-runtime-delivery.md)).                                                                                                     |
| `snapshot`     | `unknown?`                            | Point-in-time snapshot metadata captured at fire time.                                                                                                                                                                                                                    |

`ChangeKind` is a **source-agnostic** vocabulary so consumers reason about change uniformly across
sources: `created` (object entered scope), `modified` (changed while in scope), `deleted` (destroyed
upstream — **information lost**), `descoped` (still exists upstream but **left the monitor's scope** —
no information lost). `deleted` and `descoped` are deliberately distinct (e.g., a pull request
_deleted_ vs _closed_ while watching open PRs). When an observation sets `changeKind`, the runtime
copies it into the materialized event's `queryScope.changeKind` so it is filterable without each
source populating `queryScope` itself (see [002 §5.1](./002-runtime-delivery.md)). Verified:
`libs/core/src/observation/types.ts`, `libs/core/src/runtime/service.ts`.

Observation `salience` is the source's per-observation **domain judgment** of how interrupt-worthy
_this_ observation is — a domain observation (PP3), not runtime reasoning. It is deliberately named
`salience`, **not** `urgency`: `urgency` stays the monitor-level policy knob authored in `MONITOR.md`.

The runtime does **not** let a source set urgency directly. Instead it resolves the _effective_
urgency by clamping `salience` into the monitor's authored `urgency` **band** `lo..hi` (see
[001 §3.2](./001-monitor-definition.md)):
`effective = clamp(salience ?? band.lo, band.lo, band.hi)`. So a source can escalate a single
observation only **within** the band the author granted, and a `salience` outside the band is clamped
to the nearest bound. A monitor authored with a bare scalar `urgency` (the degenerate band `x..x`) can
never be escalated, so adding `salience` is always safe and backward compatible. The notify-timing and
event-materialization consequences are specified in
[002 §4.1](./002-runtime-delivery.md) and [002 §5.1](./002-runtime-delivery.md). Verified:
`libs/core/src/observation/types.ts`, `libs/core/src/runtime/service.ts`.

A watch yield is a complete finite batch whose observations and checkpoint commit together before
Interpret or the next pull. `ObservationContext.checkpoint` is removed; independent checkpoint
writes and legacy bare-observation yields are unsupported. This is a breaking plugin migration,
accepted by the user on 2026-11-01 to prevent advancing a checkpoint past unadmitted observations.
Use `yield { observations: [...], nextState }`, or an empty array for a state-only batch. Do not split
one checkpoint's covered observations across future yields. Whole-admission failure stops the
iterator and preserves its old restart baseline. See [002 §2.4](./002-runtime-delivery.md#24-watch-mode-source-state-checkpointing)
for the decision rationale, failure contract and migration examples.

### 2.4 Stateful sources

If `stateful` is `true`, the first successful `observe()` call **MAY** return an empty `observations` array while storing an initial baseline in `nextState`. That is not an error case — it is how baseline-then-detect sources work (PP6). A CLI initial baseline requires non-nullish `nextState`; zero observations alone do not establish one. State remains source-owned and may be a primitive; the CLI MUST NOT require an object or SHA shape. A `no-files-matched` diagnostic takes precedence over this baseline check. On subsequent calls, the stored state is available via `context.previousState`.

`file-fingerprint`, `api-poll`, `command-poll`, and `incoming-changes` all declare `stateful: true`. `schedule` does not declare `stateful` (defaults to `false`).

### 2.5 Sources return snapshots, not diffs; the runtime is the sole diff producer

> **Status: current.** This makes explicit, in the source contract, the division of labor already
> required by PP3 and AP3 ([000](./000-principles.md)) and implemented by the runtime's object-level
> diff ([002 §5.2](./002-runtime-delivery.md)). The rule is restated here so a plugin author reads it
> where they author a source. Formalizes a resolved decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S4; ledger rows C2, C6, C43). Verified: the contract is documented on the `Observation` /
> `ObservationResult` types (`libs/core/src/observation/types.ts`); a bundled source returns
> current-state snapshots while the runtime computes the delivery diff against its own stored
> baseline — proven end-to-end by `plugins/source-file-fingerprint/src/index.test.ts` (the
> "snapshots-not-diffs (003 §2.5)" block: the source's observation is the full current file content
> with no diff field, and the runtime — not the source — materializes the `diffText`) and
> `libs/core/src/runtime/service.test.ts` ("computes a diff against the prior snapshot").

A source **observes current state**; it does **not** compute deltas for delivery. Concretely:

- A source's job is to acquire the **current** state of the watched thing and return it as
  observations — including a `snapshotText` (and/or `snapshot` metadata) capturing _what the thing
  is now_ — together with **its own change-detection state** via `nextState` (e.g. file fingerprints,
  the last API body, a last-seen commit SHA). The `nextState` a source carries is the source's
  _internal_ mechanism for noticing _that_ something changed since it last looked; it is **not** the
  per-recipient baseline used to compute _what is new for a given consumer_.
- The **runtime is the sole producer of the diff that drives delivery.** It owns diffing,
  parameterized by **the consumer's baseline** — today the latest stored object snapshot for
  `(workspacePath, monitorId, objectKey)` ([002 §5.2](./002-runtime-delivery.md), SP5); under the
  target pipeline model, the **per-recipient** baseline/cursor right of the shared/per-recipient seam
  ([002 §1.1.2](./002-runtime-delivery.md#112-the-shared--per-recipient-seam)). A source MUST NOT
  attempt to compute "what is new for recipient X" — it cannot, because it does not hold any
  recipient's baseline.

This split is what lets one shared observation fan out to many recipients with divergent baselines
(capability C15): the source observes once; the runtime diffs that one shared snapshot against each
consumer's baseline.

> **Why a source still carries `nextState`.** Holding change-detection state in the source (the
> `stateful` baseline of §2.4) is **not** the same as the source producing the delivery diff. The
> source uses `nextState` only to decide _whether to emit an observation at all_ and to advance its
> own cursor; the meaning of "new" relative to a **consumer** is always the runtime's to compute. A
> source that emits a fully formed delta packet (and lets the runtime pass it through untouched) is
> outside this contract.

**Validation implication.** A source whose `observe()` returns pre-diffed "what changed for the
consumer" packets instead of current-state snapshots violates this rule; the bundled sources
(`file-fingerprint`, `api-poll`, `command-poll`, `incoming-changes`) all return current-state
snapshots plus `nextState`, and the runtime computes the delivered diff (see each source's
`index.test.ts` and [002 §5.2](./002-runtime-delivery.md)).

### 2.6 Composite observation (one observation from many source calls)

> **Status: current.** Formalizes a resolved decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S1, §S2 area A; ledger row C40). The bundled `api-poll` source assembles a composite observation
> via its `change-detection.composite` mode (verified: `plugins/source-api-poll/src/composite.ts` and
> the `parseCompositeConfig`/`renderCompositeSnapshot`/`buildCompositeObservation` helpers wired into
> `plugins/source-api-poll/src/index.ts`; proven by `plugins/source-api-poll/src/index.test.ts` — the
> "composite observation (003 §2.6)" block reduces N calls into one observation under one
> `objectKey`, renders a deterministic snapshot regardless of part-fetch ordering, and fails the
> whole observation on a failed underlying call; the "composite × runtime integration" block drives
> it through the real runtime, materializing one event per change under the one `objectKey` with the
> runtime computing the diff).

A single `Observation` **MAY** be assembled from **multiple** source queries or calls — many requests
reduced into **one composite whole-state snapshot** — before it leaves the source. This is the
**[Compose]** stage of the pipeline model ([002 §1.1.1](./002-runtime-delivery.md#111-the-locked-stage-order)),
which sits on the **shared** (left) side of the seam: the composition runs **once** per observation,
not per recipient.

Modeling rules:

- The composite is assembled **inside** `observe()` (or `watch()`): the source issues however many
  underlying queries it needs and returns the assembled whole as **one** `Observation`. The runtime
  sees a single observation and is unaware of the fan-in; no contract change is needed on the runtime
  side.
- The composite snapshot MUST present a **stable, deterministic** `snapshotText`/`snapshot` — the
  same underlying state assembled in the same way MUST render identically run-to-run, so the
  runtime's diff against the consumer's baseline ([§2.5](#25-sources-return-snapshots-not-diffs-the-runtime-is-the-sole-diff-producer))
  is meaningful rather than churned by call ordering or transient fields.
- The composite carries **one** `objectKey` identifying the assembled whole (the composite _is_ the
  observed object), not one per underlying call. A source that genuinely tracks many independent
  objects should instead emit many observations (or use keyed-collection change detection, §12) —
  composition is for assembling **one** logical snapshot from many calls, not for batching unrelated
  objects.
- Partial-failure policy is the source's concern: a source MAY treat a failed underlying call as a
  failed observation (no `nextState` advance, so the prior baseline is preserved per
  [002 §3](./002-runtime-delivery.md)) or as a degraded-but-valid composite, but it MUST NOT silently
  emit a composite that omits part of its declared whole without that omission being visible in the
  snapshot — otherwise the runtime would diff against an incomparable baseline.

> **Example (the C40 motivating case).** A source that must call an external API once per entity to
> reconstruct a whole document issues N calls within a single `observe()` and reduces them into one
> ordered, rendered `snapshotText` — the composite whole-body snapshot — under one `objectKey`. The
> runtime then diffs that one snapshot against the consumer's baseline exactly as it would a
> single-call snapshot.

The bundled `api-poll` source realizes this via a `change-detection.composite` block: one
`object-key` for the assembled whole plus a list of `parts` (each an `id` and a `url`). On each
`observe()` it fetches every part and renders them — **sorted by `id`** so completion order never
churns the snapshot — into one composite `snapshotText` under the one `object-key`:

```yaml
watch:
  type: api-poll
  interval: '5m'
  change-detection:
    composite:
      object-key: 'order-42' # the composite IS the object — one key for the whole
      title: 'Order 42'
      parts: # N underlying calls reduced into one snapshot
        - id: 'header'
          url: 'https://api.example.com/orders/42'
        - id: 'line-1'
          url: 'https://api.example.com/orders/42/lines/1'
        - id: 'line-2'
          url: 'https://api.example.com/orders/42/lines/2'
```

`change-detection.composite` and `change-detection.collection` (§12) are mutually exclusive:
composite assembles **one** whole from many calls, whereas keyed-collection tracks **many**
independent objects. A failed underlying call fails the whole observation (the source does not
advance its state, so the prior baseline is preserved per [002 §3](./002-runtime-delivery.md)),
rather than silently emitting a composite missing a part.

### 2.7 Sources surface raw facts; the runtime computes derived facts

> **Status: current (G15).** This section is **current** behavior. It draws the
> line between the **raw facts** a source surfaces and the **derived/relative facts** the runtime's
> Shape stage computes from them ([002 §1.1.4](./002-runtime-delivery.md#114-shape-deterministic-derived-facts)).
> It reaffirms, and does not contradict, the source/runtime split of §2.5 and PP3/AP3
> ([000](./000-principles.md)). Formalizes a resolved decision from the monitoring capability study
> ([`docs/product/monitoring-capability-exercises.md`](../product/monitoring-capability-exercises.md)
> §S2 area C, E8; ledger row **C41**).
>
> Verified: the runtime Shape stage (`libs/core/src/runtime/shape.ts`,
> `libs/core/src/runtime/shape-stage.ts`) computes the relative facts from a source's raw snapshot
> plus the injected `now`; `libs/core/src/runtime/shape-stage.test.ts` drives a source that surfaces a
> raw `deferUntil` timestamp (never a pre-computed "revealed" flag) and asserts the runtime derives
> `revealed` against `now`.

A source's job in this division of labor is to surface the **raw facts** — the observable primitives
of the watched thing — in its `snapshot`/`snapshotText`/`payload`. A source **MUST NOT** compute the
recipient-facing derived/relative facts ("past due", "stalled", "revealed", "urgent"); those are the
runtime Shape stage's job, computed once on the shared snapshot against the runtime-injected `now`.

Concretely:

- **Raw facts (source).** The source surfaces the underlying values a derived fact is computed from —
  a `due` timestamp, a `defer-until` timestamp, a `priority` field, the set of a project's child task
  states. It surfaces them **as observed**, without interpreting their relationship to the current
  time or to each other. A source MUST NOT bake the current wall-clock into the snapshot (e.g. emit a
  pre-computed "past due" flag), because that would (a) make the snapshot non-reproducible and churn
  the diff (§2.6), and (b) place a time-relative judgment — which depends on _when the runtime
  evaluates_, not on _what the source observed_ — on the wrong side of the contract.
- **Derived facts (runtime).** The runtime Shape stage computes the relative/aggregate facts from
  those raw facts plus the injected `now`
  ([002 §1.1.4](./002-runtime-delivery.md#114-shape-deterministic-derived-facts)). This is what keeps
  the derived fact deterministic, reproducible (a fixed `now` yields a fixed fact), and **shared**
  (one computation for all recipients).

The boundary is the same one §2.5 draws for diffs, applied to facts: the source observes _what is
true of the watched thing_; the runtime derives _what that means relative to now_ and _what is new for
a consumer_. A source that surfaces a stable `due` timestamp lets the runtime decide "past due" at
evaluation time; a source that emits a pre-computed "past due" flag has put runtime-time, runtime-`now`
reasoning inside the source — outside this contract.

> **Why this matters for the diff.** A pre-computed time-relative flag in the snapshot would flip from
> run to run purely because `now` advanced (a task silently crossing "due soon" with no underlying
> change), producing a phantom diff against the consumer's baseline. Surfacing the raw timestamp and
> deriving the fact in Shape — diffed only once it is rendered into the artifact
> ([002 §1.1.5](./002-runtime-delivery.md#115-shape-render-to-a-stable-artifact-then-diff-the-artifact))
> — makes the delta correspond to a real, meaningful change (the marker appearing in the rendered
> line).

**Validation implication.** A source whose snapshot embeds a time-relative or aggregate _derived_ fact
(rather than the raw inputs) violates this rule; the derived-fact computation belongs to the runtime
Shape stage. The motivating case is the E8 OmniFocus composite (§2.6): the source surfaces each task's
raw `due`/`defer-until`/`priority` and child states; the runtime derives `past due`/`due soon`/
`revealed`/`urgent`.

### 2.8 An `objectKey` is an identity, not a headline

> **Status: current.** Resolves issue [#449](https://github.com/mike-north/AgentMonitors/issues/449).
>
> Verified: `libs/core/src/observation/display.ts` (`displayObjectKey`) with
> `libs/core/src/observation/display.test.ts`; applied by `plugins/source-command-poll/src/index.ts`,
> `plugins/source-api-poll/src/index.ts`, and `libs/core/src/observation/keyed-collection.ts`.

An `objectKey` exists to give an observed object a **stable identity**, and is free to be as long as
identity requires — `command-poll` defaults it to the joined argv (§11.4), which for a `jq`-backed
poller is hundreds of characters.

A source that interpolates a **configuration-identity** `objectKey` into human-facing observation
text — `title`, `summary` — **MUST** bound it with the shared helper `displayObjectKey`, which
returns the key unchanged at or below 60 UTF-16 code units and otherwise a prefix followed by `…`,
cut at a **grapheme-cluster boundary** so truncation can never emit a lone surrogate or split a flag
or ZWJ sequence (the result may therefore be shorter than the bound). The untruncated key remains on
the observation's `objectKey` and in `payload`, so debugging and querying lose nothing.

A _configuration-identity_ key is one whose content is the monitor's own configuration rather than
the identity of a distinct observed object: `command-poll`'s joined argv (§11.4) and `api-poll`'s URL
(§4.4). Those are the cases where the key is long _because of how the monitor is written_, and where
a head-truncated prefix stays informative.

**Deliberately out of scope** (each is unbounded today, and that is the intended current behavior,
not an oversight):

- **Path-like keys** — `file-fingerprint`'s absolute file path (§3.4) and `incoming-changes`'
  repository-relative path (§6.2). A path's informative part is its **tail** (the basename), so the
  head-truncation this helper performs would destroy exactly the part a reader needs. Bounding these
  requires a path-aware ellipsis (`…/deep/dir/file.ts`), tracked as follow-up work.
- **Per-item keys in keyed collections** (§12) — the item key is the informative half of
  `<scope>#<key>`, so only the monitor-scope half is bounded; the item key is always rendered whole.
- **The `api-poll` composite fallback `objectKey`** (§2.6), which is author-supplied and expected to
  be a short label.

Consequently a nameless monitor's fallback headline is bounded **for the configuration-identity
sources only**; a nameless `file-fingerprint` monitor can still headline with a long absolute path.

The motivating failure: a delivered event whose headline was ~400 characters of the monitor's own
`jq` program. Delivered text is an agent's action surface and lands in a context window on every
delivery ([002 §5.4](./002-runtime-delivery.md#54-event-title)); an unbounded implementation detail
in that position conveys nothing and crowds out what does.

### 2.9 Execution reports and source health (current)

Both members are optional, diagnostic only, and change nothing about scheduling, events or delivery.
(The cancellation convention below does change what is recorded.)

- `ObservationResult.execution` reports the one-shot run behind a result: `failed` (the source's
  verdict), `exitCode` when the program ran to completion, `error` when it did not, and bounded
  `stdoutExcerpt` / `stderrExcerpt`. `monitor test` shows it ([005](./005-cli-reference.md)). The
  runtime MUST NOT persist it, with one exception: for a `failed` report on a result with no
  `failure`, it keeps `exitCode` on the run's batch history row
  ([002 §15](./002-runtime-delivery.md#15-persistence-schema-appendix)).
- `ObservationSource.describeHealth(config, state)` judges the latest observation from the source's
  own persisted `nextState`, returning `{ severity: 'failure' | 'warning', message }` or nothing.
  The runtime passes the state through without reading it, and `doctor` reports the answer. The
  message MUST NOT contain `env` values or command output. Later releases may add `severity` values;
  a consumer treats an unrecognized one as `warning`.
- A source whose run is cut short by daemon shutdown MAY reject with an error named
  `ObservationCancelledError`. The runtime then records no outcome, error or state change.

## 3. Bundled Source: `file-fingerprint`

Source name: `"file-fingerprint"` (verified: `plugins/source-file-fingerprint/src/index.ts` line 278).

### 3.1 Scope

```yaml
watch:
  type: file-fingerprint
  globs:
    - '**/*.ts'
  ignore:
    - '**/generated-*.ts'
  cwd: /optional/base/path
  interval: 30s
  backend: auto # optional; auto | fs-events | watchman | inotify | kqueue | windows
```

Required field: `globs`. Optional fields: `ignore` (exclude glob string or array of exclude glob
strings), `cwd` (string), `interval` (duration string), `backend` (string; see §3.9 below).

> **TARGET** — The `backend` field and the watch-mode behavior described in §3.8–§3.10 are **target**
> behavior, not current. The current implementation of `file-fingerprint` uses `observe()` only
> (the polling path described in §3.2). Everything in §3.8–§3.10 is the intended post-implementation
> contract; it MUST be marked _current_ (with `verified:` references) when the feature ships.

`globs` accepts **either** a single pattern as a bare string **or** an array of patterns
(OR-ed together). The single-file/single-glob case is therefore the one-line form:

```yaml
watch:
  type: file-fingerprint
  globs: notes.md # equivalent to globs: ['notes.md']
```

Validated by `parseScopeConfig`, which normalizes the string form to a one-element array and
throws if `globs` is missing, is neither a string nor an array of strings, is an empty array, or
contains an empty pattern. Verified: `plugins/source-file-fingerprint/src/index.ts`
(`parseScopeConfig`) and `plugins/source-file-fingerprint/src/index.test.ts` ("globs string
shorthand").

For project monitors, the effective `cwd` defaults to the runtime workspace/config root
(`ObservationContext.workspacePath`), i.e. the project directory containing `.claude`. Relative
`globs` therefore match project files by default. A relative `cwd` resolves against that same root;
an absolute `cwd` and absolute glob patterns are honored as-is. When no workspace/config root is
supplied, the source falls back to Node/glob's process-cwd behavior.

`ignore` accepts **either** a single exclude pattern as a bare string **or** an array of exclude
patterns, mirroring `globs`. The single-exclude case is therefore:

```yaml
watch:
  type: file-fingerprint
  globs: '**/*.txt'
  ignore: '**/notified-*.txt' # equivalent to ignore: ['**/notified-*.txt']
```

`ignore` excludes files from the matched set after `globs` are expanded. A path that matches `globs`
but also matches any `ignore` pattern is omitted from the baseline and from later change detection.
Ignore patterns are resolved against the same base as `globs` (including relative `cwd`/workspace
resolution), and do not support gitignore negation semantics. Use `ignore` when a monitor's fired
action writes files that would otherwise match the watched glob; for example,
`globs: ['**/*.txt']` with `ignore: ['**/notified-*.txt']` lets the action write
`notified-<timestamp>.txt` without retriggering itself. Verified:
`plugins/source-file-fingerprint/src/index.ts` (`parseScopeConfig`, `observe`),
`plugins/source-file-fingerprint/src/index.test.ts` ("ignore exclude globs"), and
`plugins/source-file-fingerprint/src/schema-parity.test.ts` ("valid bare-string ignore exclude glob
(shorthand)").

Set `cadence.interval` to control how often the runtime calls `file-fingerprint`. The default
is 30 seconds, and the runtime accepts the legacy `watch.interval` alias. The daemon's
`--poll-ms` controls how often it checks which monitors are due.

### 3.2 Behavior

The source expands each glob pattern using `globSync` with `absolute: true` and **`nodir: true`**,
then removes any paths matched by `ignore` (expanded with the same `nodir: true`). For each
remaining matched path, it confirms the path is not a directory before computing a SHA-256 hash
using Node.js `crypto.createHash('sha256')` — see below for why a second, stat-based check is
needed in addition to `nodir: true`.

**Directory entries are excluded from the matched set, via two layers.** A globstar pattern such as
`docs/**` matches the directory entry `docs/` itself, in addition to every path under it — this is
`glob`'s documented globstar behavior, not a bug in the pattern. Without any filtering, the source
would attempt to `fs.readFile` that directory entry and crash with `EISDIR`. The first layer,
`nodir: true`, filters plain directory entries out at glob-expansion time, so `docs/**` behaves as
"every file under `docs/`, recursively" — the natural reading of the pattern — for the common case.
This applies identically to `ignore` patterns. However, `nodir` is `lstat`-based: a symlink whose
target is a directory (e.g. `docs/generated -> ../build/docs`) reports as a symlink, not a
directory, so it survives `nodir` and would still reach `fs.readFile` and crash with the same
`EISDIR`. The second layer, a `stat`-based (i.e. symlink-following) regular-file check, runs
immediately before hashing each surviving path and skips it if the real target is not a regular file. Only
with both layers does the source never crash with `EISDIR` on a directory-shaped glob match.
Verified: `plugins/source-file-fingerprint/src/index.ts` (`expandGlob` for the `nodir` layer;
`entryKind` for the follow-symlink layer) and `plugins/source-file-fingerprint/src/index.test.ts`,
describe block "directory entries in glob matches (issue #377)" — tests "fingerprints only files
under docs/\*\*, never the directory itself", "ignores directory entries matched by an ignore glob
the same way", and "skips a symlink whose target is a directory, without crashing".

**Only regular files are sampled** (_current_, issue #870). A matched entry that cannot be read as
a file is skipped, and the other files are still observed: a dangling or looping symlink, a socket,
a FIFO or device, and a name that is not valid UTF-8. A permission error (`EACCES`, `EPERM`) is not
a skip: it still fails the whole observation, so the prior fingerprints are kept and nothing is
reported `deleted`. Verified: `plugins/source-file-fingerprint/src/index.test.ts`, "entries that
cannot be read as a file".

If a run matches zero files — including a glob that matches **only** directory entries, e.g.
`empty-dir/**` on a directory with no files in it — the source returns no observations and sets
`ObservationResult.outcome: "no-files-matched"`. This is a healthy, non-error outcome: the runtime
records it as a distinct `observation_history` outcome instead of ordinary `no-change`, so CLI
diagnostics can distinguish a broken glob/cwd from a matched file set with no content changes. Where
the CLI surfaces this outcome (`agentmonitors monitor test`), the message names the configured
`watch.globs` value so an author can tell "the glob matched nothing" from "the glob is fine but
nothing changed" without opening `MONITOR.md`. Verified: `apps/cli/src/commands/monitor-test.ts`
(`reportNoFilesMatched`, `formatGlobsForMessage`) and
`apps/cli/src/commands/cli.integration.test.ts` ("reports zero-match file-fingerprint scopes").

Current fingerprints are stored in `nextState.fingerprints` (a `Record<string, string>` keyed by absolute file path). On each call, the source compares each file's current hash against `context.previousState.fingerprints[filePath]`.

When a previously seen file's hash changes, the source emits one `Observation` per changed file (verified: `plugins/source-file-fingerprint/src/index.ts` lines 317–335):

- `title`: `"File changed: <absolute-file-path>"`
- `summary`: `"File changed: <absolute-file-path>"`
- `payload`: `{ filePath, previousHash, currentHash }`
- `objectKey`: `<absolute-file-path>`
- `queryScope`: `{ filePath: <absolute-file-path> }`
- `snapshot`: `{ filePath, previousHash, currentHash }`
- `snapshotText`: file content as UTF-8 string, **only if the file contains no null bytes** (`!content.includes(0)` where `content` is a `Buffer`)

The fingerprint, binary classification and textual snapshot MUST use the same byte sample.
The source checks file identity, size and nanosecond modification/change timestamps before and
after reading. A detected metadata change fails the entire observation without advancing its
checkpoint; the next scheduled call uses the prior baseline. Reported size need not equal the
readable byte count (virtual files may report zero while returning contents). There is no internal
retry or settling timer. A stable empty or partial file is legitimate input: this check cannot
infer a writer's future intent, and does not promise atomicity against undetectable concurrent
writes. Verified: `plugins/source-file-fingerprint/src/read-consistency.test.ts`.

**Where the daemon runs it (current — #790).** Configured globs can reach a hung mount, and a
matched file can be replaced by a FIFO between its type check and its read. The daemon therefore runs this source's observation in a killable child
([008 §3.4](./008-reliability-process-hygiene.md)). The child calls the package's exported
`observeFileFingerprint()`, which is the source's `observe()` plus a progress callback after each
glob or ignore expansion, each matched file's sample and each departed file's existence check. The
daemon fails an observation that makes no progress for 10 seconds; a large tree that keeps making
progress may take longer. The source's results and its contract are unchanged. A timed-out
observation fails like any other source error: the previous checkpoint is kept and no event is
produced. The result, including each observation's snapshot text (the sampled file content),
crosses the child's IPC channel in full; there is no separate size cap beyond the source's own
whole-file reads. `daemon once` uses the same child, because it holds the workspace database open
([002 §3.1](./002-runtime-delivery.md)). `monitor test` opens no database and calls the source
directly.

### 3.3 Change kinds

After the baseline run, the source classifies every observed transition and sets the observation's
`changeKind` (see §2.3):

- **`created`** — a glob-matched path with no prior fingerprint (a new file after baseline).
- **`modified`** — a matched path whose hash changed (the original behavior).
- **`deleted`** — a previously-tracked path that can no longer be read as a file: it is **gone from
  disk** (a `stat` of the absolute path reports it missing), or it is now a dangling or looping
  symlink, a directory, a socket or another non-regular entry (§3.2). Information is lost.
- **`descoped`** — a previously-tracked path that **is still a file on disk** but is no longer matched
  by the globs (only reachable when the monitor's `globs` are edited). No information is lost; the
  file is simply no longer observed.

`deleted` vs `descoped` is decided by stat-ing the absolute path. `created`/`modified` observations
carry `snapshotText` (when the file is not binary); `deleted`/`descoped` do not, as there is no
current content. The **baseline run emits nothing** — it only records fingerprints — so a first run
never reports its matched files as `created`. The baseline is detected by the absence of a valid
prior `FingerprintState` in `context.previousState`. Verified:
`plugins/source-file-fingerprint/src/index.ts`.

### 3.4 Salience policy

`file-fingerprint` classifies a `deleted` observation as **`salience: 'high'`** because information
is permanently lost and an agent should react promptly. All other change kinds (`created`,
`modified`, `descoped`) carry **no `salience`** field (which the runtime treats as the band floor —
`salience ?? band.lo`). This means:

- A monitor authored with `urgency: normal..high` over a watched directory will receive a `high`-urgency
  delivery when a file is deleted and a `normal`-urgency delivery for any other change.
- A monitor authored with a bare scalar `urgency: normal` (the degenerate band `normal..normal`)
  is **never escalated** — the clamp formula preserves backward compatibility regardless of `salience`.

Verified: `plugins/source-file-fingerprint/src/index.ts` (`buildAbsentObservation`) and the
salience + end-to-end escalation tests in
`plugins/source-file-fingerprint/src/index.test.ts`.

### 3.5 Glob scope resolution: sigil-based syntax for user-level monitors (_target_)

> **Status: target** (Refs #194). The **project-level** behavior described in §3.1 — resolving
> bare-relative `globs` against `context.workspacePath` — is **current** and unchanged. The rules
> below add two new scope classes (absolute and home-relative) that are valid forms for
> **user-level** monitors. User-level bare-relative glob rejection is **target** pending a guard in
> `agentmonitors validate`. See [001 §6.1](./001-monitor-definition.md) for the authoring
> perspective. Project-relative fan-out for user-level monitors (one definition → N
> workspace-scoped instances) is **out of scope** for this release and is tracked in issue #258.

#### 3.5.1 Scope class determination

The scope class of every pattern in a monitor's `globs` (and `ignore`) array is determined by the
**leading character** of each pattern string. No separate `scope:` field is used.

| Leading character  | Scope class      | Resolution                                                                                                                                                    |
| ------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/`                | Absolute         | Passed to `globSync` unchanged. `cwd` is irrelevant.                                                                                                          |
| `~`                | Home-relative    | Expanded via `os.homedir()` (see §3.5.2) before being passed to `globSync`. `cwd` is irrelevant.                                                              |
| _(any other char)_ | Project-relative | Resolved against `context.workspacePath` exactly as today (§3.1). `cwd` is resolved against that same root if provided; `globSync` is called with that `cwd`. |

This determination runs **per pattern**, not per monitor. However, the no-mixing rule (§3.5.3)
means that in practice all patterns in a given monitor will have the same scope class.

#### 3.5.2 `~` expansion rule

A pattern whose first character is `~` **MUST** be expanded using `os.homedir()` before glob
expansion:

- `~` alone → `os.homedir()`
- `~/…` → `os.homedir() + '/…'`

The expanded result is an **absolute path**, and `globSync` is called with it as if it were a
`/`-prefixed pattern (no `cwd` involvement).

`~user` forms (patterns beginning with `~` followed immediately by a character other than `/`)
are **not** supported and **MUST** be rejected at `agentmonitors validate` with a clear error:

> _"`~user` home expansion is not supported. Use an absolute path or `~/…` instead."_

**Rationale:** `~user` expansion requires looking up another user's home directory via
platform-specific APIs that are unreliable in daemon contexts. The common author intent
("files in my home directory") is fully covered by `~/…`. The restriction is narrow and
self-correcting via the validate error.

#### 3.5.3 No-mixing rule

All patterns within a single monitor's `globs` array (and `ignore` array) **MUST** belong to the
same scope class. A monitor that mixes scope classes — for example, one `/var/log/x.log` (absolute)
and one `src/**/*.ts` (project-relative) in the same `globs` array — **MUST** be rejected at
`agentmonitors validate` with a clear error:

> _"Mixed glob scope classes in one monitor: found absolute and project-relative patterns. Split
> into two monitors — one per scope class."_

**Why this constraint exists:** a single monitor corresponds to a single `sourceState` and a
single baseline. Mixing scope classes would produce a baseline spanning both user-level files and
project-relative files, making the baseline ambiguous when a daemon serves multiple workspaces
(does the project-relative half belong to workspace A, workspace B, or all of them?). Two
monitors with separate identities, separate baselines, and separate event streams avoid the
ambiguity cleanly.

**Scope classes involved in the no-mixing rule:**

- absolute + home-relative = **allowed** (both are workspace-agnostic; technically two classes
  but both resolve without a workspace; `agentmonitors validate` **SHOULD** warn that mixing
  these two in one monitor is unusual but **MUST NOT** reject it as an error)
- absolute + project-relative = **rejected**
- home-relative + project-relative = **rejected**

> _Note:_ in practice, mixing absolute and home-relative is extremely unlikely (authors either
> watch files under `~` or at an absolute path, not both in one monitor). The SHOULD-warn rather
> than MUST-reject treatment keeps the rule simple without creating a false positive footgun.

#### 3.5.4 User-level monitor glob constraint (target)

A `MONITOR.md` living in a **user-level monitors root** (the global config root rather than a
project `.claude/monitors/` directory) **MUST NOT** use bare-relative `globs`. The daemon cannot
determine which workspace root to resolve bare-relative patterns against for a user-level monitor
without the project-relative fan-out machinery (issue #258), and silently resolving against the
daemon process `cwd` would produce wrong paths.

`agentmonitors validate` **MUST** detect this condition and reject it with a clear error:

> _"Bare-relative globs in a user-level monitor are not supported (Refs #258). Use `/…` for
> absolute paths or `~/…` for home-relative paths instead."_

Until the user-level context flag is propagated into the validation path, this check **MUST** be
implemented conservatively: if the validator is invoked with a `--user-level` flag (or an
equivalent context indicating the monitors directory is not a project `.claude/monitors/`
directory), bare-relative patterns are rejected. Without that flag, bare-relative patterns are
accepted as project-relative (preserving the current behavior for project-level monitors). The
mechanism for communicating user-vs-project context to `validate` is an implementation detail;
the observable contract is: **bare-relative + user-level = validate error**.

#### 3.5.5 Events from workspace-agnostic monitors

A `file-fingerprint` user-level monitor whose `globs` are all absolute or all home-relative
produces **workspace-agnostic** events: events whose `workspacePath` is `null`. These are
projected into **all lead sessions** via the existing `sessionsForWorkspace(null)` path.

This reuses existing infrastructure: workspace-agnostic events already exist in the runtime for
other sources. No new projection machinery is required for the absolute/home-relative forms.

Project-relative user-level monitors (which would produce per-workspace events from a single
definition) require the fan-out machinery tracked in issue #258 and are **not** covered here.

#### 3.5.6 Concrete examples

**Valid — home-relative user-level monitor (target):**

```yaml
# In a user-level monitors root (global config root)
watch:
  type: file-fingerprint
  globs:
    - '~/notes/**/*.md'
    - '~/inbox.txt'
```

`~/notes/**/*.md` and `~/inbox.txt` are both home-relative. `~` is expanded to `os.homedir()`.
The resulting events have `workspacePath: null` and project into all lead sessions.

**Valid — absolute user-level monitor (target):**

```yaml
watch:
  type: file-fingerprint
  globs:
    - '/var/log/app.log'
    - '/etc/hosts'
```

Both patterns are absolute. The resulting events have `workspacePath: null`.

**Valid — project-level monitor using bare-relative (current; unchanged):**

```yaml
# In a project .claude/monitors/ directory
watch:
  type: file-fingerprint
  globs:
    - 'src/**/*.ts'
    - 'package.json'
```

Bare-relative in a project-level monitor. Resolved against `context.workspacePath` as today. No
change to existing behavior.

**Invalid — bare-relative in a user-level monitor (target; rejected at validate):**

```yaml
# In a user-level monitors root — INVALID
watch:
  type: file-fingerprint
  globs:
    - 'src/**/*.ts' # ERROR: no workspace to resolve against at user level
```

`agentmonitors validate` rejects this with a clear error directing the author to use `~/…` or
an absolute path.

**Invalid — `~user` form (target; rejected at validate):**

```yaml
watch:
  type: file-fingerprint
  globs:
    - '~alice/notes.md' # ERROR: ~user expansion is not supported
```

`agentmonitors validate` rejects this with a clear error directing the author to use an absolute
path or `~/…`.

**Invalid — mixed scope classes (target; rejected at validate):**

```yaml
watch:
  type: file-fingerprint
  globs:
    - '/var/log/app.log' # absolute
    - 'src/**/*.ts' # project-relative — MIXES scope classes
```

`agentmonitors validate` rejects this with a clear error directing the author to split into two
monitors.

#### 3.5.7 Validation implications

The following test scenarios cover the sigil-based glob scope feature:

- **Happy path — home-relative user-level monitor:** a user-level monitor with
  `globs: ['~/notes/x.md']` is accepted by `agentmonitors validate`; the `~` in the pattern
  expands to `os.homedir()` at observe time; the resulting event has `workspacePath: null`; the
  event projects into a lead session for a different workspace (workspace-agnostic projection).
- **Happy path — absolute user-level monitor:** a user-level monitor with
  `globs: ['/var/log/x.log']` is accepted; the event has `workspacePath: null`.
- **Happy path — fixed single file:** a user-level monitor with a single fixed file path
  (e.g., `globs: ['/etc/hosts']`) is accepted; this is the simplest workspace-agnostic form.
- **Happy path — project-relative project monitor (current, unchanged):** a project-level monitor
  with `globs: ['src/**/*.ts']` continues to resolve against `context.workspacePath` exactly as
  today; no behavior change.
- **Negative — bare-relative in user-level monitor:** `agentmonitors validate --user-level`
  with `globs: ['src/**/*.ts']` exits non-zero with a message referencing #258 and directing the
  author to use `~/…` or an absolute path.
- **Negative — `~user` form:** `agentmonitors validate` with `globs: ['~alice/notes.md']` exits
  non-zero with a message saying `~user` expansion is not supported.
- **Negative — mixed scope classes:** `agentmonitors validate` with
  `globs: ['/var/log/x', 'src/foo.ts']` exits non-zero with a message directing the author to
  split into two monitors.
- **Cross-session projection:** a workspace-agnostic event (from an absolute or home-relative
  user-level monitor) projects into a session whose `workspacePath` is a project directory
  different from where the monitor is defined — proving `sessionsForWorkspace(null)` is used.

### 3.8 Watch mode: event-driven change detection (TARGET)

> **Status: target.** This section and §3.9–§3.10 describe the intended implementation of
> `watch()` for `file-fingerprint`. None of this is current behavior; the current source uses
> `observe()` only (§3.2). These rules MUST be moved to _current_ status with `verified:`
> references when the feature ships (process: [004 §5–6](./004-validation-testing.md)).

`file-fingerprint` **MUST** implement `watch()` and declare `watchMode: 'pull'` (§2, G5/NP4).
Watch mode is the **default change-detection mechanism for long-lived `file-fingerprint`
monitors**. Monitor cadence governs target reads in both watch and poll mode (see §3.9).

The watcher MUST be implemented via **`@parcel/watcher`** (auto mode by default). `@parcel/watcher`
is an in-process N-API native addon that transparently uses the most capable backend available
(FSEvents on macOS, inotify on Linux, ReadDirectoryChangesW on Windows, or Watchman when the user
has it installed), ships prebuilt binaries so there is no compile-on-install step, and requires no
external daemon process. It therefore preserves the local-first "ordinary dev-tool process" posture
(PP9, NP1).

#### Why `observe()` is retained (non-negotiable)

`watch()` does not replace `observe()`; both MUST be implemented:

1. **`daemon once`** executes a single in-process tick with no event loop to host a watcher; it
   MUST call `observe()` directly (see [002 §10.1](./002-runtime-delivery.md)).
2. **Unreliable filesystems** — network mounts, some FUSE/overlay/container filesystems — cannot
   deliver reliable OS-level events; polling is the only correct mechanism on those.

When the runtime's tick loop calls `observe()` while an active watcher is running for the same
monitor, it MUST skip that monitor's `observe()` call (G5/NP4, [002 §2.3](./002-runtime-delivery.md)).
`daemon once` always uses `observe()` regardless of whether `watch()` is implemented.

#### How watch works

`watch()` opens an `@parcel/watcher` subscription for the resolved glob tree (`cwd` + `globs` +
`ignore` patterns). When the OS or Watchman delivers a file-system event for a matched path:

1. The source re-computes the SHA-256 fingerprint of the affected file(s).
2. It compares against the in-memory fingerprint state (the same `FingerprintState` shape as
   `nextState` in §3.2).
3. It collects changed, created, or deleted paths into the finite `observations` array, using the
   same observation shape (§3.2), change-kind classification (§3.3), and salience policy (§3.4).
4. It yields `{ observations, nextState }`, associating the resulting fingerprint state with exactly
   that batch. The runtime commits both before requesting a newer batch.

A small internal coalesce window (~50–100 ms) MAY be applied before emitting, to absorb
editor atomic-save sequences (write-tmp → rename) as a single change event. This is an
implementation detail of the watcher driver and MUST NOT affect the observation shape.

The `context.signal` abort is the watcher's stop signal: `watch()` MUST close the underlying
`@parcel/watcher` subscription and stop yielding when `context.signal` fires. The runtime aborts
the signal on daemon shutdown, monitor removal, or watcher error (see [002 §2.3](./002-runtime-delivery.md)).

#### Startup reconciliation (reconcile-on-start)

When a watcher boots — either at daemon startup or after a restart — it MUST perform a one-shot
`observe()` call against the **persisted fingerprint baseline** before opening the watcher
subscription. This reconcile-on-start pass detects any file changes that occurred while the daemon
was offline, so no downtime loss occurs. The reconcile observation flows through the same
notify-dispatch → materialization → projection pipeline as any other observation (PP1, PP6).

The sequence is:

1. Load the persisted `sourceState` (fingerprints baseline).
2. Run one full `observe()` pass against the current file tree; emit any resulting observations
   through the runtime's `ingest()` path.
3. Record the updated fingerprint state as the in-memory watcher baseline.
4. Open the `@parcel/watcher` subscription (§3.8 above).

> **Example (reconcile-on-start net diff).** The daemon is stopped for two minutes; during that
> time `foo.ts` is modified and `bar.ts` is deleted. When the daemon restarts, the reconcile pass
> diffs the current file tree against the persisted baseline, emitting a `modified` observation for
> `foo.ts` and a `deleted` observation for `bar.ts`. The watcher then opens and from that point
> forward delivers events in real time. No changes made during the downtime window are lost.
>
> **Test implication.** A test that stops the daemon, mutates a watched file, restarts, and
> immediately calls the watcher boot sequence MUST see the mutation surfaced as a reconcile
> observation before any OS-level watcher events arrive.

### 3.9 Backend selection and failure policy (TARGET)

> **Status: target.** Part of the §3.8 event-driven feature. All rules here are target.

The optional `backend` scope field controls which underlying watching mechanism `@parcel/watcher`
uses. When omitted it defaults to `auto`.

| Value       | Meaning                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `auto`      | Use the best available native backend. Watchman is used if installed; otherwise FSEvents / inotify / ReadDirectoryChangesW / kqueue. |
| `fs-events` | macOS FSEvents API (macOS only).                                                                                                     |
| `watchman`  | Meta Watchman daemon (must be installed separately by the user).                                                                     |
| `inotify`   | Linux inotify API (Linux only).                                                                                                      |
| `kqueue`    | BSD/macOS kqueue API.                                                                                                                |
| `windows`   | Windows ReadDirectoryChangesW API (Windows only).                                                                                    |

Two distinct failure policies apply depending on whether `backend` is `auto` or pinned:

**`auto` (default): fall back to polling with a loud warning.**

If watcher initialization fails under `auto` (e.g., the filesystem is a network mount that does
not deliver events, or `@parcel/watcher` cannot load its native addon), the source MUST:

1. Fall back to `observe()` on the configured monitor cadence (default 30 seconds).
2. Surface a **loud warning** on the monitor — visible in `agentmonitors monitor explain` output —
   describing that watch mode is unavailable and the monitor is polling instead.

Degradation to polling MUST NOT be silent. Silent degradation would mask infrastructure problems
(e.g. a developer unaware that a network mount cannot deliver events) and defeat the purpose of
the `backend: auto` selection.

**Pinned backend (`fs-events`, `watchman`, `inotify`, `kqueue`, `windows`): fail the monitor.**

If the pinned backend is unavailable, the source MUST fail the monitor with a clear, actionable
error. It MUST NOT silently fall back to a different native backend or to polling.

Rationale: an author who pins a backend (e.g., `backend: watchman`) has expressed a hard
requirement — typically because `auto` would pick a less capable mechanism for a very large tree.
Silently using a different mechanism would defeat that requirement without any signal to the author.

**Important: `@parcel/watcher`'s own behavior does not enforce this policy.** `@parcel/watcher`'s
native behavior is to fall back to its default backend if the pinned one is unavailable. The
`file-fingerprint` implementation MUST therefore check backend availability itself — before
delegating to `@parcel/watcher` — and reject the monitor with an explicit error when a pinned
backend is not available on the current platform or system. Delegating the check to the library is
insufficient.

> **Example (pinned fail-loud).** A monitor declares `backend: watchman` on a machine where
> Watchman is not installed. The source detects that Watchman is unavailable (e.g., by testing the
> `watchman` binary or probing the socket), fails the monitor with
> `"file-fingerprint: pinned backend 'watchman' is not available on this system"`, and does not
> fall back to FSEvents or polling. The error is surfaced in `daemon once` / `daemon run` error
> output and in `agentmonitors monitor explain`.
>
> **Test implication.** A test that supplies `backend: watchman` while Watchman is not available
> MUST see a monitor-level failure (not a silent polling fallback). A test that supplies `backend:
auto` with watcher init forced to fail MUST see the monitor switch to polling AND a warning
> visible in its explain output.

### 3.10 Source-state batches during watch (TARGET)

> **Status: target for file-fingerprint.** The event-driven source feature in §3.8 must adopt the
> current core batch contract in [002 §2.4](./002-runtime-delivery.md#24-watch-mode-source-state-checkpointing).
> No bundled source implements continuous watch yet.

The fingerprint state associated with a finite batch of file observations is yielded as that
batch's `nextState`. It must not include changes whose observations are deferred to another batch.
The runtime persists the fingerprint baseline and observations together before optional Interpret.
A checkpoint-only reconciliation yields `{ observations: [], nextState }`; it may not bypass pending
source observations. Do not use an out-of-band callback or rely on warning-and-continue after a
failed state write: whole-admission failure closes the iterator and preserves the old baseline.

On restart, reconciliation begins from the last committed baseline. A crash before admission
requires replay of that batch; a crash after admission must find its events or recovery obligations
along with the advanced baseline. A source that intentionally lags checkpoints can replay already
admitted changes, so this contract does not promise exactly-once acquisition or delivery.

## 4. Bundled Source: `api-poll`

Source name: `"api-poll"` (verified: `plugins/source-api-poll/src/index.ts` line 147).

### 4.1 Scope

```yaml
watch:
  type: api-poll
  url: 'https://api.example.com/status'
  method: GET
  headers:
    Accept: application/json
  interval: 5m
  timeout: 30s
  auth:
    type: bearer
    token-env: API_TOKEN
  # change-detection is OPTIONAL. When omitted, the strategy is inferred from the
  # response Content-Type (§4.2). Set it only to override the inferred default.
```

The common "watch a web page" case needs **no** `change-detection` block at all:

```yaml
watch:
  type: api-poll
  url: 'https://example.com/page'
  interval: 5m
```

Required field: `url` (string). Important optional fields: `method`, `headers`, `interval`, `auth`, `timeout`
(request/body deadline, default `30s` — see §4.9), `change-detection`.

The top-level `cadence` configures the observation interval or cron. The runtime also accepts
legacy `watch.interval`. `api-poll` defaults to five minutes (001 §3.1).

`method` defaults to `GET` in the schema and in the `fetch` call if absent from config.

### 4.2 Change-detection strategies

Supported strategies (verified: `plugins/source-api-poll/src/index.ts`, `ChangeStrategy` type and `hasChanged` function):

| Strategy      | Semantics                                                                                                                                                                  | Use for                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `text-diff`   | Compare raw response body strings.                                                                                                                                         | HTML pages, plain-text status pages — the correct choice for web pages |
| `json-diff`   | Parse both bodies as JSON, then compare their `canonicalizeJson` strings from `@agentmonitors/core`. Ignores object key order and whitespace while preserving array order. | JSON APIs                                                              |
| `status-code` | Compare only HTTP status codes; body changes are ignored.                                                                                                                  | Watching whether an endpoint goes up/down (e.g. 200 → 503)             |

For example, `{"items":[{"b":2,"a":1}]}` and `{"items":[{"a":1,"b":2}]}` compare equal.
Changing `[1,2]` to `[2,1]` counts as a change. Core verifies these ordering rules in
`libs/core/src/observation/json-comparison.test.ts`.

**Reading the body** (_current_, issue #892). `api-poll` chooses the encoding in this order, and drops
a byte-order mark:

1. A UTF-8 or UTF-16 byte-order mark decides.
2. A body that is valid UTF-8 is read as UTF-8, even when its label says otherwise, because a wrong
   label can map different text to the same characters. Bodies labelled UTF-16 or ISO-2022-JP that
   contain NUL or escape bytes, respectively, keep their label.
3. Otherwise the charset in `Content-Type` decides, and UTF-8 when it is missing or unknown.

`json-diff`, keyed collections (§12) and the runtime's structural `diffText` compare an integer
literal that a number cannot hold by its digits, so `9007199254740992` and `9007199254740993`
differ and are distinct collection keys. Other numbers compare by value, so `1`, `1.0` and `1e0`
are equal; non-integer literals keep double precision. A body equal to the saved one is not parsed for
comparison, and only a body with a run of 16 or more digits takes the slower exact parse. State saved
by an earlier version, which read every body as UTF-8 and rounded large keys, is compared with the
new body read the same way, so only a difference in content is reported.
`command-poll` change detection still rounds large integers (_target_: the same rule). Verified:
`plugins/source-api-poll/src/index.test.ts`, "reading response bodies".

**`json-diff` renders a structural `diffText`, not a text line diff (issue #437).** This `strategy`
value is read by the runtime's diff renderer (the source-agnostic `change-detection.strategy` this
row and §11.3 describe) to choose how `diffText` is rendered, not only whether a change occurred:
`strategy: json-diff` produces
added/removed/changed elements or key paths (`buildJsonDiff`) instead of `buildTextDiff`'s line-level
diff, which degrades to a whole-line remove-all/add-all on compact single-line JSON. See
[002 §5.2](./002-runtime-delivery.md#52-snapshots-and-diffs) for the renderer's full behavior
(identity heuristics, bounded output, and the parse-failure fallback to `buildTextDiff`).

Setting `snapshot.strategy` is a **bundled-source convention** (`source-api-poll`, `source-command-poll`
both set it), not a requirement of the [§2 source contract](#2-source-contract) — a third-party source
MAY opt into it the same way to get the structural renderer, but the contract does not mandate every
`Observation`'s `snapshot` carry a `strategy` field. A source that omits it (or emits `snapshot` at all)
simply always renders via `buildTextDiff` (`changeDetectionStrategyOf` returns `undefined` for anything
that isn't a metadata object with a string `strategy` field).

**`change-detection.strategy` is optional (issue #230).** When the author **omits** it, the strategy is
**inferred from the response `Content-Type`**: a JSON media type (`application/json` or any
structured-syntax `+json` suffix such as `application/ld+json`, per RFC 6838) infers `json-diff`;
everything else — `text/html`, `text/plain`, and a missing/unknown `Content-Type` — infers `text-diff`.
This makes the common "watch a web page" case zero-config: omit `change-detection` and the source picks
`text-diff` for an HTML page and `json-diff` for a JSON API automatically.

Rendered HTML can still be a noisy input even when `text-diff` is the correct strategy. Many real
status pages embed per-request timestamps, CSRF tokens, nonces, or build metadata, so the raw HTML
body differs on every poll despite no user-visible status change. For status-page monitoring,
authors SHOULD prefer a machine-readable status endpoint when available (for example, a
Statuspage-style `/api/v2/status.json` URL) because JSON summary endpoints are generally stable
until the status itself changes. If only rendered HTML is available, authors SHOULD expect noise and
pair the monitor with a `notify.strategy: debounce` window when appropriate.

**An explicit `change-detection.strategy` always wins.** When the author specifies a strategy it is used
**verbatim**, with no inference and no Content-Type override — user specification is absolute. So an
explicit `json-diff` against an HTML page stays `json-diff` (and triggers the warning below), and an
explicit `text-diff` against a JSON body stays `text-diff`. (Verified: `plugins/source-api-poll/src/index.ts`,
`resolveStrategy` / `isJsonContentType`; `plugins/source-api-poll/src/index.test.ts`.)

If `json-diff` parsing fails for either body, the implementation falls back to raw text comparison
(verified: `plugins/source-api-poll/src/index.ts`, `hasChanged`). Because that fallback is silent and
is almost always the wrong strategy for the body in question, the source attaches a **non-fatal
warning** to the `ObservationResult` (`ObservationResult.warnings`) when an **explicit** `strategy: json-diff`
is configured but the fetched body does not parse as JSON. (An **inferred** strategy never warns: inference
picks `json-diff` only for JSON `Content-Type`s, so it never mismatches the body — issue #230.)
`agentmonitors monitor test` prints the warning (`Warning: api-poll: change-detection.strategy is json-diff
but the response … does not parse as JSON; … Use strategy: text-diff …`) so the author sees the
misconfiguration during a dry-run rather than getting quietly wrong diffing in production. The warning does
not change the observation outcome — the baseline/diff still proceeds via the text fallback. (Verified:
`plugins/source-api-poll/src/index.ts`; `plugins/source-api-poll/src/index.test.ts`. Issues #219, #230.)

### 4.3 Authentication

Auth is configured via the `auth.type` field.

**Bearer:** resolves the token from `auth.token` first, then from `process.env[auth['token-env']]`. If neither yields a value, `resolveAuth` throws:

> `Bearer auth requires a token. Set the <VAR> environment variable or add auth.token to your monitor's scope config.`

(Verified: `plugins/source-api-poll/src/index.ts` lines 52–59.)

**Basic:** uses `auth.username` and `auth.password` (both default to empty string if absent), Base64-encodes `username:password`, and sets `Authorization: Basic <encoded>`.

### 4.4 Observation identity

When a change is detected, the source emits one observation (verified: `plugins/source-api-poll/src/index.ts` lines 175–196):

- `title`: `"API response changed: <url>"` — `<url>` is **redacted** (userinfo, query, and fragment
  stripped, the same treatment warning text gets) and then bounded per
  [§2.8](#28-an-objectkey-is-an-identity-not-a-headline); overridden by the monitor's authored
  `name` at materialization ([002 §5.4](./002-runtime-delivery.md#54-event-title)). Redaction is
  required because title/summary are durably persisted and delivered to agents, and a polled URL
  routinely carries a token; the author's exact URL stays on `objectKey`/`payload.url`.
- `summary`: `"API response changed: <url>"` (identically redacted and bounded)
- `payload`: `{ url, status, strategy, body }`
- `snapshotText`: response body as a string (always set; no binary check)
- `objectKey`: `<url>`
- `queryScope`: `{ url: <url> }`
- `snapshot`: `{ url, status, bodyLength, strategy }`

This treats the polled URL as the source-defined object identity (SP3).

At `high` urgency, a change with no diff yet (the first one after the source baseline) delivers the
response body as the new value ([002 §9.1](./002-runtime-delivery.md#91-high-urgency)).

> **Warning:** at `high` urgency the start of the response body is shown verbatim to the agent and
> recorded in the host transcript, including fields that never change. Do not point a `high` monitor
> at an endpoint that returns credentials.

**Note:** Unlike `file-fingerprint`, `api-poll` always sets `snapshotText` to the response body without a binary check. The `snapshot` field records `bodyLength` and `strategy` rather than full body content.

### 4.5 Stateful behavior

`api-poll` declares `stateful: true`. The first **successful (2xx)** call fetches the URL, stores
`{ body, status }` as `nextState`, and returns an empty `observations` array. Subsequent calls compare
against `context.previousState` and emit an observation only when `hasChanged` returns `true`.

A **non-2xx** response is not a valid baseline for body-diffing strategies — see §4.8.

**A baseline belongs to one target** (_current_, issue #890). `nextState` also records a digest of
what is watched: `url`, `method`, whether the strategy is `status-code` (which stores no body), and
the `collection` block; in composite mode (§2.6), `method` and the parts' ids and URLs. When it
differs, the next successful call takes a new baseline and emits nothing. `auth`, `headers` and
`timeout` are not part of it, so rotating a credential does not discard a change; a token carried in
the URL itself is part of the URL. State saved before the digest was recorded is compared as before,
and records it. Verified: `plugins/source-api-poll/src/index.test.ts`, "editing what is watched".

### 4.8 Non-2xx responses → errored observation

A non-2xx HTTP response (e.g. a `401` from a missing/invalid bearer token, a `403`, a `404`, a `500`
error page) is **not** silently used to establish or advance a change-detection baseline for the
`text-diff` and `json-diff` strategies. Baselining on an error body makes a misconfigured monitor
appear to "work" — it would baseline on, and then diff, error pages — with no signal that auth or the
URL is broken (the failure mode in issue #220, where a bad token produced `HTTP 401` yet the monitor
validated and observed "successfully").

Instead, for `text-diff`/`json-diff` the source **throws** on a non-2xx status with a status-bearing
message:

> `api-poll received HTTP <status> from <url> — check auth/url; not establishing a baseline on an error response`

Because the source throws, the runtime records an **`errored`** observation outcome (no `nextState`
advance, so any prior baseline is preserved per [002 §3](./002-runtime-delivery.md)); `daemon once` /
`daemon run` include it in their error reporting; `monitor history` shows the tick as `errored`; and
`monitor test` reports `Observation failed: api-poll received HTTP <status> …`.

**Exception — `status-code`:** the `status-code` strategy exists precisely to detect status
transitions (an endpoint going `200 → 503`). For it, a non-2xx status is a legitimate **observed
signal**, not an error — the status itself is the watched object — so `status-code` does **not** throw
on non-2xx. Only the body-diffing strategies treat a non-2xx as an error, because diffing an error
body is meaningless.

Successful (2xx) responses baseline and diff exactly as before (no regression). This is distinct from
§4.6 **network**-level failures (ECONNREFUSED, DNS, timeout), which throw before any response status is
known; §4.8 covers transport-level success with a non-2xx status. (Verified:
`plugins/source-api-poll/src/index.ts`; `plugins/source-api-poll/src/index.test.ts`. Issue #220.)

### 4.6 Network error propagation

When Node `fetch` throws (ECONNREFUSED, ENOTFOUND, timeout, …), it wraps the real OS-level error as `err.cause`. The source catches the `TypeError("fetch failed")`, builds a composite message `"fetch failed: <cause.message>"`, and re-throws a new `Error` with that message and `cause` set to the original fetch error. This means `monitor explain` and observation-history audit rows show the real reason (e.g. `"fetch failed: connect ECONNREFUSED 127.0.0.1:9999"`) instead of the generic `"fetch failed"`. (Verified: `plugins/source-api-poll/src/index.ts`.)

### 4.7 `monitor test` baseline output

`agentmonitors monitor test` for an `api-poll` monitor prints the HTTP status code and response body
size (UTF-8 bytes, via `Buffer.byteLength`) after establishing a successful baseline, before running
the second observation. For body-diffing strategies (`text-diff` / `json-diff`), only **2xx**
responses establish that baseline; non-2xx responses are rejected as errored observations per §4.8.
This output therefore surfaces successful-but-suspicious responses, such as a misconfigured endpoint
returning an empty 200. A monitor that intentionally watches non-2xx status transitions should use
`change-detection.strategy: status-code`, where the status itself is the observed signal.

Note: network-level failures (ECONNREFUSED, DNS, timeout) throw _before_ any baseline is
established and are handled separately by §4.6 error propagation; they do not produce a status/size
line. Example output for a successful (transport-level) request:

```
Testing monitor "api-health" (source: api-poll)...

Baseline established. The "api-poll" source requires a prior baseline before it can detect changes.
  HTTP 200 (1234 bytes)
Running a second observation to demonstrate change detection...
```

### 4.9 Request duration, response size, and composite concurrency bounds (issue #304)

A stalled or huge endpoint must not wedge a whole tick, delay unrelated monitors, exhaust daemon
memory, or amplify the local SQLite database (P1 daemon availability). `api-poll` enforces the six
bounds below, each covered by a documented default with — for the deadline — a validated
per-monitor override:

| Bound                                                       | Default                                            | Override                                                                                                                                                                     |
| ----------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request/body deadline                                       | `30s`                                              | `timeout` (scope field, duration string, `OPERATION_TIMEOUT_PATTERN`, e.g. `"1m"`); at most `2147483647`ms (~24.8 days) — the largest delay Node's `setTimeout` can schedule |
| Response body size cap (per part)                           | 10 MiB (10 × 1024 × 1024 bytes)                    | not configurable; not enforced at all for `change-detection.strategy: status-code`                                                                                           |
| Composite cumulative artifact-byte budget                   | 10 MiB, summed across ALL parts' rendered sections | not configurable                                                                                                                                                             |
| Composite concurrency                                       | 5 parts in flight at once                          | not configurable                                                                                                                                                             |
| Composite part count (issue #304 review, third round)       | 50 `parts` entries max                             | not configurable                                                                                                                                                             |
| Composite part `id` length (issue #304 review, third round) | 256 characters max                                 | not configurable                                                                                                                                                             |

**Request/body deadline.** A single `AbortController`-backed timer, started when the request is
issued, bounds the ENTIRE exchange — connecting, receiving headers, and streaming the body to
completion — not just the initial `fetch()` call. A server that never sends headers and a
server that sends headers promptly but then stalls or trickles a chunked body are both aborted at
the same deadline. On abort, the source throws:

> `api-poll request to <url> timed out after <timeoutMs>ms`

exactly like a network-level failure (§4.6): the runtime records an **`errored`** observation, no
`nextState` advance, and any prior baseline is preserved. Under an HTTP/2 or socket-teardown race,
undici can reject a mid-body read with a raw `TypeError: terminated` instead of the `AbortError`
this source's own timer produces; that race is still classified as the same "timed out" error
(checked via `controller.signal.aborted`, not just the caught error's type), so a caller never sees
the raw undici error leak through.

`timeout` defaults to `30s` when omitted — meaning `config['timeout']` is `undefined` — (matching
`command-poll`'s default, 003 §11.1) and is resolved by core's shared `parseOperationTimeoutMs`
helper (exported next to `parseDuration`, and used by both `api-poll` and `command-poll` so the
grammar and default cannot drift between the two plugins). A _present_ value that is not a string
(a number, `null`, …) is a misconfiguration, not "omitted", and is rejected rather than silently
defaulted:

> `Invalid timeout: expected a string matching <OPERATION_TIMEOUT_PATTERN> (e.g. "30s"), got <type>.`

A present string is parsed with `parseDuration`, so a malformed value throws the same descriptive
`Invalid duration: "<value>". Expected format: <number><s|m|h|d>` error as every other duration
field. Three values `parseDuration` alone would accept are rejected up front, so the parser and the
JSON Schema `pattern` for `timeout` (`OPERATION_TIMEOUT_PATTERN`) always agree:

- A **zero-length** value (`"0s"`, `"0m"`, `"0h"`, `"0d"`) — which would abort every request before
  it could ever complete — is rejected with `Invalid timeout: "<value>". A zero-length timeout is
not allowed; specify at least 1 unit (e.g. "1s").`.
- A **leading-zero** value (`"01s"`, `"007m"`, …) — the schema pattern already rejects these, but
  `parseDuration`'s own `\d+` digit group would otherwise accept them, a schema/parser mismatch —
  is rejected with `Invalid timeout: "<value>". A leading zero is not allowed; use "1s" instead of
"01s" …`.
- A value exceeding **`2147483647`ms** (~24.8 days, e.g. `"25d"`) — the largest delay Node's
  `setTimeout` can schedule; a longer value silently overflows to a near-instant timer instead of
  the author's intended deadline — is rejected with `Invalid timeout: "<value>" (<ms>ms) exceeds
the maximum supported deadline of 2147483647ms (~24.8 days) …`. `OPERATION_TIMEOUT_PATTERN` bounds
  each unit's digit run to `Math.floor(2147483647 / <unit's ms-per-unit>)` — `2147483`s, `35791`m,
  `596`h, `24`d — so the schema rejects an over-bound value like `"25d"` at authoring time too,
  instead of the narrower, parser-only check an earlier round of this contract shipped with.

In composite mode (§2.6), the **same** deadline applies independently to **each** part — a failing
part errors the whole composite immediately (see **Composite concurrency** below) without starving
or serializing the others.

**Response body size cap.** The cap is enforced twice, because `Content-Length` is not
authoritative:

1. **Early rejection.** If the response declares a `Content-Length` header above the cap, the
   source aborts the request and releases the (unread) response body back to the connection pool,
   then throws before reading any body bytes:

   > `api-poll response from <url> declares Content-Length <n> bytes, exceeding the 10485760-byte cap`

2. **Streamed counting (the authority).** Regardless of what — or whether — `Content-Length` was
   declared (it is absent under chunked transfer encoding, and can simply be wrong), every chunk
   read from the response body stream is counted; once the running total exceeds the cap, the
   source aborts the in-flight request and throws:

   > `api-poll response from <url> streamed <n> bytes, exceeding the 10485760-byte cap`

Either path is a thrown error (not a truncated result): the runtime records an `errored`
observation, exactly as for the deadline. `api-poll` never baselines or persists a partial or
oversized body — unlike `command-poll`'s stdout cap (003 §11.2), which truncates and still treats
the capped output as a valid, diffable result. The difference matches the failure mode: a huge
command output is still meaningful once capped, but treating a stalled/incomplete HTTP body as a
successful baseline would silently corrupt future diffs.

**`status-code` is exempt from the byte cap.** `change-detection.strategy: status-code` never
inspects the response body — the status transition IS the watched object (§4.2, §4.8) — so
`api-poll` skips reading the body entirely for it: the response is released back to the connection
pool via `cancel()` without buffering or counting a single byte. This is strictly cheaper than the
body-diffing strategies AND means a `status-code` monitor watching a large endpoint (e.g. a big
static artifact whose availability is being tracked) is never subject to the 10 MiB cap — it can
still observe a `200 → 503` transition even though the response body, if read, would exceed the
cap. This exemption applies only when `change-detection.strategy` is written explicitly as
`status-code`; an omitted strategy is inferred from the response `Content-Type` (§4.2) and can only
resolve to a body-diffing strategy, so the body is always read in the inferred case.

**Composite concurrency.** Composite mode (§2.6) issues one call per `parts` entry within a single
`observe()`. Without a bound, a composite with many parts starts every request at once, multiplying
both the stalled-connection risk and memory pressure this issue exists to bound. `api-poll` runs at
most 5 part-fetches concurrently; when there are more than 5 parts, each completed fetch's slot is
immediately taken by the next queued part (a bounded worker pool, not fixed batches of 5). Every
part still gets the same request/body deadline and byte cap as a single-URL monitor. A failing part
(non-2xx per §4.8, timeout, or oversize) fails the whole composite observation **immediately** —
the pool races a dedicated failure promise against the worker pool, so the batch rejects the moment
the first part fails rather than waiting for other in-flight parts to reach their own deadline —
and aborts every other in-flight part via a shared `AbortSignal` instead of letting them run to
completion. Either way `nextState` never advances and the prior baseline is preserved; the
concurrency bound changes only how many requests are in flight at once and how fast a doomed batch
surfaces its failure, not the composite's all-or-nothing semantics.

**Composite cumulative artifact-byte budget.** The per-part 10 MiB cap (above) bounds any ONE
part's response body; the 5-worker concurrency bound (above) bounds how many parts are in flight
AT ONCE — but neither bounds the aggregate size of the assembled composite. A composite with many
small parts, each individually far under the per-part cap (e.g. 12 parts × 1 MiB), could still
assemble and baseline a `snapshotText`/`nextState` many times larger than any single-URL monitor's
response, persisted every tick. `api-poll` therefore also tracks the running SUM of every part's
**rendered** section — the `## <id>\n<body>` text `renderCompositeSnapshot` emits for it, not just
its raw response body — across the whole composite; once that running total exceeds the same
10 MiB figure (reused, not a second configurable knob), the source throws:

> `api-poll composite "<objectKey>" exceeded the 10485760-byte cumulative rendered-artifact budget
after part "<partId>" (<n> bytes across the composite's framed parts fetched so far) — reduce the
number/size of parts or split into multiple monitors`

This fails the whole composite exactly like a non-2xx or oversized part: `mapWithConcurrency`
aborts every other in-flight part via the shared `AbortSignal`, `nextState` never advances, and the
prior baseline is preserved.

**Composite part count and part-`id` length (issue #304 review, third round).** The byte budget
above bounds aggregate _size_, but bounds neither the number of parts nor a single part's `id`
length — and a reviewer showed both matter independently of body size: 100,000 empty-body parts (0
cumulative body bytes) completed 100,000 requests and produced a 1,699,998-byte baseline without
tripping the (then body-only) budget, and a single empty-body part with an 11 MiB `id` produced an
11,534,340-byte baseline the same way, since `renderCompositeSnapshot` frames every part with
`## <id>\n` regardless of how large the body is. `api-poll` therefore also caps:

- `change-detection.composite.parts` at **50 entries** — rejected in both the JSON Schema
  (`maxItems`, so `agentmonitors validate`/`monitor test`/`watch declare` catch it at authoring
  time) and the parser (`change-detection.composite.parts must not exceed 50 entries (got <n>)`,
  defense in depth for a hand-edited `MONITOR.md` that skipped validation — 002 §2.2).
- each part's `id` at **256 characters** — rejected the same way in both the schema (`maxLength`)
  and the parser (`change-detection.composite.parts[<i>].id must not exceed 256 characters (got
<n>)`).

Both are structural rejections at config-parse time, before `observe()` issues a single request —
neither reviewer repro shape above ever reaches the network under this bound. The part-count cap
also bounds **worst-case tick duration**: with `MAX_COMPOSITE_CONCURRENCY` (5) workers, a composite
takes at most `ceil(parts / 5) * timeout` to resolve or fail, so at the 50-part cap and the default
30s timeout, one composite's worst case is `ceil(50 / 5) * 30s = 300s` (5 minutes) — a known,
documented ceiling rather than an unbounded function of how many parts an author (or a
misconfigured/compromised MONITOR.md) declares.

(Verified: `plugins/source-api-poll/src/index.ts`, `MAX_RESPONSE_BYTES`, `MAX_COMPOSITE_BYTES`,
`MAX_COMPOSITE_CONCURRENCY`, `readBoundedBody`, `fetchBody`, `observeComposite`;
`plugins/source-api-poll/src/composite.ts`, `MAX_COMPOSITE_PARTS`, `MAX_PART_ID_LENGTH`,
`framedPartByteLength`, `parseCompositeConfig`;
`libs/core/src/notify/notifier.ts`, `parseOperationTimeoutMs`, `DEFAULT_OPERATION_TIMEOUT_MS`,
`OPERATION_TIMEOUT_PATTERN`, `MAX_OPERATION_TIMEOUT_MS`;
`plugins/source-api-poll/src/map-with-concurrency.ts`;
`plugins/source-api-poll/src/index.test.ts`, "request/body bounds (issue #304)",
"composite cumulative byte budget (issue #304 review, second + third round)",
"composite part-count and part-id bounds (issue #304 review, third round)";
`plugins/source-api-poll/src/map-with-concurrency.test.ts`;
`libs/core/src/notify/notifier.test.ts`.)

## 5. Bundled Source: `schedule`

Source name: `"schedule"` (verified: `plugins/source-schedule/src/index.ts` line 47).

### 5.1 Scope

```yaml
watch:
  type: schedule
  label: Daily review
cadence:
  cron: '0 9 * * 1-5'
  timezone: America/Los_Angeles
```

Optional source field: `label` (string). The source emits a tick when called. Its monitor
**MUST** set a cron, through `cadence.cron` or the legacy `watch.cron`, or an explicit interval,
through `cadence.interval` or the legacy `watch.interval`
([001 §3.1](./001-monitor-definition.md#31-watch)). Legacy `watch.cron` and `watch.timezone`
remain supported by the runtime and carry through to the historical observation metadata. A
`cadence` block takes precedence over them. `init --type schedule` scaffolds the `cadence` form.

### 5.2 Behavior

The `schedule` source does **not** declare `stateful`, so it defaults to stateless.

The source does not decide when it is due — that is the runtime's responsibility. Whenever `observe()` is called, it emits **exactly one observation** (verified: `plugins/source-schedule/src/index.ts` lines 59–77):

With legacy `watch.cron`:

- `title` and `summary`: `label` if provided, otherwise `"Scheduled trigger: <cron>"`
- `payload`: `{ cron, timezone: timezone ?? 'UTC' }`
- `objectKey`: `<cron>`
- `queryScope`: `{ cron: <cron>, timezone: <resolved-timezone> }`
- `snapshot`: `{ cron, timezone: <resolved-timezone>, triggeredAt: context.now.toISOString() }`

Without legacy cron metadata, the title and summary use `label` or `"Scheduled trigger"`.
The object key is `tick`, payload and query scope are empty objects, and the snapshot
contains `triggeredAt`.

`timezone` resolves to `'UTC'` when not provided in config. There is no IANA timezone validation in the plugin itself — the scheduling engine owns timezone interpretation.

**Authoring-time IANA validation (issue #297).** A present `timezone` MUST be a name
`Intl.DateTimeFormat` accepts (e.g. `America/New_York`, `UTC`) — checked by core's
`invalidTimezoneError()`, wired into `validateWatchScope()` (verified:
`libs/core/src/schema/validate-scope.ts`), the same source-agnostic supplemental check
`change-detection.collection` uses (§12). `agentmonitors validate`, `monitor test`, and `watch
declare` (007 §4.2) all call `validateWatchScope()` and therefore reject an invalid `watch.timezone`
with an actionable error before a monitor is ever ticked. `tick()` itself does **not** call
`validateWatchScope()` (it scans and evaluates monitors directly), so a hand-edited `MONITOR.md`
with a bad timezone that skipped `validate` still reaches the runtime — see 002 §2.2's defensive
isolation, which is the last line of defense for that case.

## 6. Bundled Source: `incoming-changes`

Source name: `"incoming-changes"` (verified: `plugins/source-incoming-changes/src/index.ts`).

Package: `@agentmonitors/source-incoming-changes`. Registered via `registerCoreSources` and available as an `agentmonitors init --type incoming-changes` template (issue #39).

### 6.1 Scope

```yaml
watch:
  type: incoming-changes
  paths:
    - 'src/'
    - 'lib/'
  branch: main # optional — defaults to HEAD
  cwd: /repo/root # optional — defaults to process.cwd()
```

Required field: `paths` (array of strings — path prefixes or globs passed to `git diff -- <paths>`). Optional fields: `branch` (string, git ref to resolve; defaults to `HEAD`), `cwd` (string, repository working directory for all git calls).

`incoming-changes` defaults to a 30-second observation interval (001 §3.1).

### 6.2 Behavior

`incoming-changes` is `stateful: true`. The first call resolves the authored revision unchanged
via `git rev-parse --verify --end-of-options <ref>` to one complete object ID, then separately
resolves `<object-id>^{commit}` to a commit SHA. It stores that SHA as `nextState: { ref: '<sha>' }`
and returns an empty `observations` array. This is the baseline run; it does **not** report the
existing tree as changed.

On subsequent calls, the source:

1. Resolves the current commit SHA.
2. Diffs `<previousRef>..<currentRef>` with `git diff -z --name-status -c core.quotePath=false -- <paths>` (NUL-delimited, no C-quoting of non-ASCII paths).
3. Emits one `Observation` per changed file:
   - `objectKey`: the file path (relative, as reported by git)
   - `changeKind`: `created` (status `A` or `C`), `modified` (status `M`, `R`, `T`), or `deleted` (status `D`)
   - `title`: `"Git ref change: <path> (<changeKind>)"`. The wording MUST NOT say or imply that
     someone else made the change (§6.4).
   - `summary`: `"<title> in latest step <from7>..<to7>: <sha> <subject> (<author>); ..."`, listing the commits
     in `<previousRef>..<currentRef>` that touch the file, newest first, at most 3, followed by
     `; and N more` when there are more. When there are none (for example after a reset backwards),
     or `git log` fails, the text after the range is `no new commits for this file`.
   - `payload`: `{ path, status, fromRef, toRef, commits }`, where `commits` is the listed
     `{ sha, author, subject }` entries. Author and subject are repository-authored text: control
     and format characters are replaced by spaces and each is cut at 72 characters. Both are
     unverified: `author` is whatever name the commit records, not a checked identity.
   - `queryScope`: `{ path: <file-path> }`
   - `snapshotText`: new file content (via `git show <toRef>:<path>`) for `created`/`modified` when the file is text (not binary); absent for `deleted` and binary files
4. Returns `nextState: { ref: currentRef }`.

### 6.3 Resumption token and restart-safety

The resumption token is the last-seen commit SHA. If the daemon is offline across multiple commits, the next `observe()` call diffs from the stored SHA to the current HEAD — the net diff across all missed commits is reported in a single batch. This is deliberate (PP6).

**Commit context after catch-up.** The range and commit list in `summary` and `payload` describe the
most recent observed step for that file, which is why `summary` says `latest step`. When a session
has several unread events for one file, default `net` delivery
([002 §9.2.1](./002-runtime-delivery.md#921-per-monitor-diff-delivery-granularity)) delivers the
newest event, and its `Changes:` diff can span several steps (from what the session last saw), while
its `summary` and `payload` still cover only the latest step. Earlier steps' commits are not listed
there.

`author` and `subject` are unverified repository text (§6.2).

### 6.4 v1 scope boundary

`incoming-changes` v1 fires on **any** movement of the tracked ref that changes the content under
`paths`: a pull, merge or fast-forward, your own local commit, and a reset backwards. With `branch`
omitted the tracked ref is `HEAD`, so checking out a different commit or branch also fires. With
`branch` naming a branch, a checkout does not move it and does not fire. The source compares the two
commits' content and does not determine who made a change. Filtering to "only others' changes / only on fetch-merge" is a planned later refinement, not v1. A non-fast-forward advance (rebase, force-push) yields a meaningful net `git diff <prev>..<current>` and will not crash.

`incoming-changes` is a local commit-graph source, not a remote-ahead detector. It observes the ref
as resolved in the workspace; it does not contact remotes and therefore does not notice upstream
commits before local refs advance. To watch remote branch tips without fetching, use `command-poll`
with `git ls-remote origin refs/heads/<branch>` (§11.8).

### 6.5 Error resilience

**Current**, resolving the previous silent-wait rule per [decision #555](https://github.com/mike-north/AgentMonitors/issues/555#issuecomment-6665229474) (Refs #305):

- Current-ref resolution MUST verify one commit object. Commit-ish expressions and annotated tags
  peeling to commits are accepted; tree/blob objects, unknown refs, option-looking invalid refs,
  inaccessible/non-repository cwd, and unavailable Git reject with an ordinary source `Error`.
  Arguments use an array with an option terminator; SHA-1 and SHA-256 object IDs are supported.
  Resolve the authored expression **unchanged** to a single complete object ID before adding
  commit-peeling syntax to that validated ID. Appending `^{commit}` directly to authored input
  can change a file path (`HEAD:payload`) or a commit-search regex (`:/Initial`) instead of
  verifying object type. For example, tracking files `payload` and `payload^{commit}` MUST NOT
  allow `HEAD:payload` to establish a blob baseline. Conversely, `:/Initial` MUST retain its
  ordinary Git meaning and baseline the matching commit, even when it differs from HEAD.
  HEAD, full object IDs, annotated commit tags and extended single-commit expressions remain
  valid. This preserves [Git revision syntax](https://git-scm.com/docs/gitrevisions); it is object
  verification, not a restriction to branch-name syntax.

- The exact error message is:

  > incoming-changes: could not resolve the configured ref "<ref>" to a commit in "<repository>". Check watch.cwd (an accessible Git repository), watch.branch (default HEAD), and that git is installed. No baseline was established or advanced; continuous monitoring will retry.

  `<ref>` is the configured `branch` (`HEAD` when omitted) and `<repository>` is the absolute form
  of `cwd`. Each is cut at 160 characters and JSON-quoted, with remaining control, format and line
  separator characters escaped, so the message stays on one line. It contains no raw child stderr.
  The runtime isolates it as `errored`, keeps the last-good source and notify state, and retries
  automatically. It emits no synthetic source event. On recovery, diff from the last-good SHA;
  if no baseline ever succeeded, establish the first baseline without emitting the existing tree.

- If `git diff` fails (e.g., the stored SHA was gc'd), `observe()` re-baselines quietly:
  `{ observations: [], nextState: { ref: currentRef }, outcome: 'rebaselined' }`. A history rewrite
  whose old commit remains diffable produces the ordinary net diff, not an automatic rebaseline.
- `git show` failures (per-file snapshot fetch) remain nonfatal and omit `snapshotText`; the
  observation is still emitted. Resolve, diff and show explicitly capture child stderr and MUST
  NOT leak it to the terminal, including when an error is caught.

No public unavailable outcome, schema or stored-state migration is introduced. Source consumers
that previously assumed resolution always fulfilled must now handle the existing rejection
contract. The runtime already does so. Its existing error path leaves the scheduling timestamp
unchanged (due monitors retry each daemon tick; #559 tracks that retry cost). Held debounce and
rollup work still flushes at its own deadline or window while the source fails
([002 §2.6](./002-runtime-delivery.md)). Already-materialized events remain deliverable.

## 7. Source Registry, Validation, and Schema Generation

### 7.1 SourceRegistry

`SourceRegistry` (exported from `@agentmonitors/core`, verified: `libs/core/src/observation/registry.ts`) is an in-memory registry of source plugins. It exposes:

| Method     | Signature                                        | Behavior                                                                                    |
| ---------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `register` | `(source: ObservationSource): void`              | Adds the source. **Throws** `Error` if a source with the same `name` is already registered. |
| `get`      | `(name: string): ObservationSource \| undefined` | Returns the source or `undefined` if not found.                                             |
| `has`      | `(name: string): boolean`                        | Returns whether a source with that name is registered.                                      |
| `list`     | `(): ObservationSource[]`                        | Returns all registered sources as an array.                                                 |
| `names`    | `(): string[]`                                   | Returns all registered source names as an array.                                            |

At startup the CLI registers only the bundled sources (via `registerCoreSources`,
`apps/cli/src/sources.ts`); the registry then holds those resolved plugins. Third-party plugin
**discovery and installation are not implemented** — the `source install`/`update`/`remove`/`search`
commands are placeholders that print a manual-install hint (NP3). See §8.

### 7.2 Schema generation

`generateMonitorSchema(sources: ObservationSource[]): JsonSchema` (exported from `@agentmonitors/core`, verified: `libs/core/src/observation/schema-generator.ts`) composes a full JSON Schema from all registered sources' `scopeSchema` fragments.

The generated schema:

- Uses `$schema: 'http://json-schema.org/draft-07/schema#'`
- Declares top-level required fields: `watch`, `urgency`
- Requires `watch.type` and constrains it to the enum of registered source names
- Uses `allOf` with `if/then` conditionals (each `if` requiring `watch.type`) to enforce the correct per-source config shape inside `watch:` for each `type` value
- Validates the `notify` field with a `oneOf` covering `debounce` (requires `settle-for`) and `throttle` (requires `suppress-for`)
- Accepts an optional `tags` array of strings

### 7.3 Validation behavior

The current CLI validation command extracts the source config from `watch:` minus `type` and enforces
the selected source's full `scopeSchema` with the core `validateScope` helper. The `scopeSchema` name
is a plugin API term; monitor authors write those fields flat inside `watch:`. Validation coverage is
documented in [004-validation-testing.md](./004-validation-testing.md).

## 8. Plugin Discovery and Installation Notes

The CLI exposes `source search`, `source install`, `source update`, and `source remove`, but those commands are currently placeholders. Therefore:

- Third-party source plugins remain a supported architectural concept.
- Plugin discovery and installation are **not yet implemented** CLI workflows.

This is an explicit non-property of the current product (NP3).

## 9. Examples

### 9.1 File watcher example

```yaml
watch:
  type: file-fingerprint
  globs:
    - 'src/**/*.ts'
  cwd: /workspace
```

**What this example proves:** `file-fingerprint` scope is file-system oriented; `cwd` changes where glob patterns are resolved (passed as the `cwd` option to `globSync`), while `objectKey` and `queryScope.filePath` always use the absolute file path regardless of `cwd`.
When this example is authored as a project monitor, a relative `cwd` is resolved from the
workspace/config root.

### 9.2 Status-code-only API watcher

```yaml
watch:
  type: api-poll
  url: 'https://api.example.com/health'
  change-detection:
    strategy: status-code
```

**What this example proves:** Body changes alone do not trigger this monitor when `strategy: status-code` is set. Object identity is still the URL even when change detection narrows what counts as a change.

### 9.3 Schedule source with label (legacy `watch.cron` form)

```yaml
watch:
  type: schedule
  cron: '0 9 * * 1-5'
  timezone: America/New_York
  label: Morning standup reminder
```

**What this example proves:** When `label` is provided, the observation `title` and `summary` use the label rather than the cron expression. `objectKey` is always the cron string, not the label.

## 10. Validation Implications

Source-level tests SHOULD verify:

- Stateful sources (`file-fingerprint`, `api-poll`, `incoming-changes`) return no observations on the first baseline run and return observations on subsequent runs when changes occur.
- Different source configurations do not share baseline state accidentally (state is keyed per monitor instance, not per source name).
- `json-diff` ignores irrelevant JSON key ordering and whitespace differences between responses.
- `status-code` ignores body-only changes.
- Schedule observations are emitted whenever the runtime calls `observe()`, regardless of whether the cron expression would have fired at `context.now`.
- Source errors are surfaced clearly for invalid required config: missing `globs`, missing `url`, or unresolved bearer token (see §4.3 for the exact error message format); missing `paths` for `incoming-changes`.
- `incoming-changes` emits no observations on the baseline run; subsequent runs report net changes since the stored ref; a gc'd or force-pushed ref triggers a silent re-baseline.
- `file-fingerprint` includes `snapshotText` for text files and omits it for binary files (files containing null bytes).

## 11. Bundled Source: `command-poll`

> **Status: current — shipped** (PP7). The source proposed in issue
> [#81](https://github.com/mike-north/AgentMonitors/issues/81) — the local-process sibling of
> `api-poll` — is implemented as the bundled package `@agentmonitors/source-command-poll`. It runs a
> configured command on the tick loop, captures the result, and reports change using snapshot-diff
> strategies. Verified: `plugins/source-command-poll/src/index.ts` (source) and
> `plugins/source-command-poll/src/index.test.ts` (the §11.7 validation list); registered via
> `registerCoreSources` (`apps/cli/src/sources.ts`) with an `init --type command-poll` template
> (`apps/cli/src/commands/init.ts`), covered by `apps/cli/src/commands/cli.integration.test.ts`.

`command-poll` exists so that any CLI-backed system (`git`, `gh`, `kubectl`, build tools, task
managers) can be monitored purely through `MONITOR.md` config, with **zero domain-specific source
code in this repo** (non-goal reaffirmed from #81). The driving example is a local productivity CLI
(`ofocus today --json`), but nothing below is specific to it.

> **Warning:** at `high` urgency the start of the command's stdout is shown verbatim to the agent
> and recorded in the host transcript
> ([002 §9.1](./002-runtime-delivery.md#91-high-urgency)). Do not use a `high` monitor on a command
> that prints credentials.

### 11.1 Scope

```yaml
watch:
  type: command-poll
  command: ['ofocus', 'today', '--json'] # argv array — REQUIRED
  interval: 5m
  cwd: /optional/working/dir
  env: # optional literal additions/overrides
    NO_COLOR: '1'
  timeout: 30s
  key: ofocus-today # optional objectKey override
  change-detection:
    strategy: json-diff
```

| Field                           | Type             | Required | Default     | Description                                                                                                                                                            |
| ------------------------------- | ---------------- | -------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`                       | `string[]`       | Yes      | —           | Argv array; `command[0]` is the executable (resolved via `PATH`). `minItems: 1`.                                                                                       |
| `interval`                      | duration string  | No       | `30s`       | Legacy poll interval. Set top-level `cadence` to control how often the monitor observes.                                                                               |
| `cwd`                           | `string`         | No       | see below   | Working directory for the child process.                                                                                                                               |
| `env`                           | `object<string>` | No       | `{}`        | Literal env vars merged over the inherited daemon environment.                                                                                                         |
| `timeout`                       | duration string  | No       | `30s`       | Wall-clock limit; expiry is an **execution failure** (§11.5). Parsed via core's shared `parseOperationTimeoutMs` (§4.9) — a zero-length value (`"0s"`, …) is rejected. |
| `key`                           | `string`         | No       | joined argv | Overrides the observation `objectKey` (§11.4).                                                                                                                         |
| `change-detection.strategy`     | enum             | No       | `text-diff` | `text-diff` \| `json-diff` \| `exit-code` (§11.3).                                                                                                                     |
| `change-detection.ignore-paths` | `string[]`       | No       | `[]`        | Plain `json-diff` paths removed before comparison (§11.3).                                                                                                             |

**`cwd` resolution** (issue #444 review, finding 826): an **absolute** `cwd` is used as-is, unchanged.
A **relative** `cwd` resolves against the runtime workspace/config root for a project monitor — the
same base `file-fingerprint` already resolves a relative `cwd`/`globs` against (§3.1) — rather than the
daemon process's own working directory. When `cwd` is **omitted entirely**, a project monitor now
defaults to that same workspace/config root instead of the daemon's own working directory; a user-level
monitor (no workspace/config root available) keeps the pre-existing default, the daemon's own process
working directory. This is what lets a scaffolded `MONITOR.md` that never mentions `cwd` still target
the right directory after the project is relocated, cloned elsewhere, or shared to a teammate's checkout
— the runtime resolves the workspace root fresh on every tick from wherever `MONITOR.md` was found,
never from a value an earlier scaffold baked into the file.

**`command` MUST be an argv array; a shell string form MUST NOT be accepted.** The child is spawned
directly (`execFile` semantics, `shell: false`): there is no word-splitting, globbing, quoting, or
injection surface, and what executes is exactly what the author wrote, token for token. This is the
decision for #81's first open question; a bare-string `command` (which would imply implicit shell
word-splitting) is rejected — an author who needs shell features writes them into a script and polls
the script. Like plain spawn, Linux glibc may run a shebang-less executable with `/bin/sh`
(§11.2); argv elements remain separate literal arguments and are never joined as shell source.

**Shell features are opt-in, not implicit.** An author who genuinely needs a pipeline or shell
operator spawns a shell _explicitly_ in argv form — `command: ['sh', '-c', 'git status -sb | grep ahead']`
— which the source runs verbatim like any other argv (the shell is `argv[0]`, chosen by the author,
not silently interposed by the source). This is the supported inline equivalent of "write a script
and poll it." When `command` is given as a bare string, `parseScopeConfig` rejects it with a message
that names this `['sh', '-c', …]` form, so the common pipeline mistake is self-correcting. Verified:
`plugins/source-command-poll/src/index.ts` (`parseScopeConfig` error) and
`plugins/source-command-poll/src/index.test.ts` ("guides a bare-string command toward the sh -c argv
form", "accepts an explicit sh -c argv form").

**`env` is merged over the inherited daemon environment** (decision for #81's second open
question). Restricting the inherited environment adds hygiene, not security — the command runs as
the same user the daemon does, and an author who can write `MONITOR.md` can already run anything
that user can — so v1 does not pay the usability cost of an allow-list. Secrets reach the command
the same way `api-poll`'s `auth.token-env` does: via the daemon's environment, never inline in
`MONITOR.md`. `env` **values MUST NOT be persisted** in any observation `payload`, `snapshot`, or
runtime state row.

### 11.2 Execution model

One execution per due tick (`observe()` only — no `watch()` in v1, per #81): spawn `command` with
`cwd`/`env`, capture `stdout`, `stderr`, and the exit code, enforcing `timeout` (SIGTERM at expiry,
SIGKILL after a 5s grace). `stdout` capture is capped at **1 MiB**; output beyond the cap is
discarded and the result is marked `truncated: true` (a truncated result still diffs — but see the
validation note in §11.7).

**POSIX commands are self-bounding** ([008 §3.3](./008-reliability-process-hygiene.md), #470).
An asynchronous launcher starts an in-group watchdog through a short-lived intermediate. It waits
for the timer-armed acknowledgement, reaps the intermediate and drains its IPC channel before replacing itself with the
authored command. The watchdog is reparented within the same group, never a waitable child of the
authored command; commands that reap all children can finish normally.
**Current Linux adoption contract:** when the observer is namespace PID 1 or is already a child
subreaper, it MUST reap only its own reported watchdogs. The watchdog writes its PID, current parent and `/proc`
start time directly to a dedicated private observer pipe, completing partial writes and closing
that descriptor before it arms any deadline. The pipe passes through both intermediates without
sharing the admission-status stream: an elapsed watchdog deadline cannot kill the messengers
before they forward its identity. Registration can arrive before adoption; that exact lifetime
remains pending while its reported intermediate still owns it. On a Linux arming failure the
intermediate drains and reaps its unarmed watchdog before reporting failure, including when
registration itself could not be completed. Before every `waitpid(pid, WNOHANG)`, the observer MUST verify
that this exact lifetime is a zombie child of itself in the launcher's original group and session.
Missing, unreadable or changed identity MUST withhold the wait. It MUST NOT use wildcard waits,
signal while reaping, or reap when neither PID 1 nor a subreaper; macOS is unchanged. For example,
a reported PID that has been recycled or is still running cannot be waited on. Private watchdog
registration does not establish journal ownership or signal authority. The reaper polls only
outstanding reported lifetimes with an unreferenced timer, retiring it when none remain. It never
installs a general child-exit handler or enables subreaping on the caller. Verified by
`watchdog-reaper.test.ts` (identity, state, pending adoption and eligibility refusal),
`watchdog-registration.test.ts` (registration before timers and unarmed-child failure reaping),
`watchdog-reaping.test.ts`
(real Linux subreaper and libuv exit statuses), and `watchdog-reaping.docker.test.ts` (12 bounded
observations as PID 1 without an init, zero remaining `/proc` zombies).
The command retains its PID, process group and
inherited ownership mark; argv remains literal. Values containing NUL bytes fail before execution
rather than being truncated at the native string boundary. Executable paths retain their authored
spelling, including relative paths and kernel symlink/`..` traversal. The command cwd is set before
lookup. Linux calls libc `execvpe`: glibc's ENOEXEC fallback to `/bin/sh`
matches plain spawn on the same libc. macOS retries EINTR, continues PATH search after
EACCES/ENOENT/ENOTDIR, and stops on other errnos (including ENOEXEC). At exhaustion, EACCES takes
precedence if encountered; otherwise the last errno is reported. Names containing `/` bypass PATH;
empty PATH components use the bare filename. The authored program starts with the default signal
dispositions and empty signal mask of a normal spawn, including SIGPIPE/SIGXFSZ. Internal Node
startup must not change an admitted authored command's resource limits: every soft/hard
pair matches a plain spawn from the same running parent. Node startup can raise its own soft
`RLIMIT_NOFILE`, but never changes its hard limit. The source synchronously captures the
parent's soft and hard open-file values directly with native `getrlimit` through the
package's vendored binding, loaded lazily and cached per process on supported POSIX hosts.
Resource capture and Linux watchdog reaping share one parent-side native binding and libc handle;
adding reaping must not initialize a second binding or change the captured budget.
The 16-byte native pair is encoded as exact BigInt decimal strings or platform-specific
`unlimited` over the configuration pipe, including finite values above 2^53. Capture does
not generate diagnostics or write files; its work does not scale with sockets, handles or
workers. Linux binding admission reads `/proc/self/maps` once before requiring the binary,
accepting only a file-backed `libc.so.6` or `libc-2.N.so` with no musl-shaped
name in any path or synthetic label segment (the fail-closed rule in §11.2). Unreadable, empty or ambiguous evidence refuses
with `glibc is required`; no diagnostic report or subprocess runs. The native glibc
symbol is checked only after this admission.
After watchdog arming, the launcher reads the native pair and refuses a hard-field mismatch
against the captured value: Node never changes that field, so drift is unexpected. It keeps
the native hard bytes, restores the exact soft value and reads back both fields through
native `getrlimit`/`setrlimit` before exec. Other limits pass through unchanged; the watchdog
keeps its own limits. Failed binding load or capture refuses execution before spawn with
`RLIMIT_NOFILE` and the operation; native read/restore failures include errno. A hard-field
or read-back mismatch also refuses execution. Each refusal retains the previous baseline.
Capture follows committed ownership admission; a capture failure adds no PID suspicion and
leaves the committed life mark available to the existing reconciliation path. Verified:
`resource-limits.test.ts` compares every native resource pair with plain spawn on macOS/Linux,
including macOS large soft/hard values and symbolic infinity, and exercises native load/read
failures, no reports/writes, binding reuse and a one-second observation with a link-local UDP
peer, more than 1,000 handles and a busy worker. `self-bound.test.ts` verifies
watchdog-before-restore ordering, native restore failures and hard-field/read-back mismatches.
Internal Node
helpers use absolute Node and native-module paths and need only the command-life mark in their
startup environment. Authored and inherited variables, including `PATH`, `HOME`, `TMPDIR` and `NODE_OPTIONS`, never enter
helper startup environments. The complete intended command environment travels only over the
configuration pipe and reaches native exec as envp (apart from the ownership-mark override), so
helper program size does not reduce the environment budget accepted by plain spawn. Linux installs
the authored PATH at the native boundary because libc `execvpe` searches its caller's PATH. The launcher calls libc
through the packaged native binding, with a separate close-on-exec status pipe. Before execution,
it clears close-on-exec and nonblocking mode on stdin/stdout/stderr using the platform's
variadic `fcntl` ABI. It reads both descriptor and status flags back, preserving access mode,
append mode and all unrelated status flags. Authored native I/O has plain spawn's blocking
semantics even when Node helper startup changed those flags; stdin remains `/dev/null`
under the source's ordinary ignored-input configuration. A failed flag operation, failed
read-back, surviving close-on-exec flag or surviving `O_NONBLOCK` refuses
execution with `Could not retain command stdio` and preserves the prior baseline. Frames are written
completely, retrying short writes. Missing frames, trailing partial bytes, unknown frame kinds and
invalid schemas fail closed and retain the prior baseline; valid frames may span multiple reads. An
unwritable error status terminates the helper by signal so it cannot become an authored result. Both
ESM and CJS consumers resolve that binding relative to the source package itself. Native-load
failures explain that platform native exec support could not be loaded and retain the underlying
error detail. Other startup/initialization failures retain their own error detail without that
module-loading label. Ordinary exec failures (ENOENT interpreter, EACCES, E2BIG, and ENOEXEC where spawn
reports it) report errno and a short message naming the program, without a native abort, core file
or crash report. They preserve failing health and the prior successful baseline (§11.5). Arming
failure is an execution failure and no authored work runs. No synchronous subprocess, FIFO or
blocking IPC open runs on `observe()`; Linux native admission performs the single
synchronous procfs maps read described above. The watchdog's referenced timers send SIGTERM at the absolute
deadline and SIGKILL after the fixed grace using its own current-group target (`kill(0, …)`). Its
continued membership supplies identity safety, independent of daemon liveness and command stdio.
Once a normally completed finite observation has captured its output, it releases the whole original
group through the watchdog, including any remaining background work. Timeout failures retain the
full kill grace; after observation settlement the caller-side control channel is unreferenced so a
finished consumer can exit during that grace. The watchdog retains its own referenced timers. Daemon
EOF alone never releases the bound. This also covers background descendants that close every
inherited descriptor. Re-sessioned descendants remain restart-sweep work. Windows command admission is
unsupported and refused before spawn; the retained Windows cleanup path is not an admission fallback.

Restart cleanup preserves a group's independent bound when a member is uncertain and
current evidence identifies a watchdog: the same life mark plus
`AGENTMONITORS_COMMAND_ROLE=watchdog` in kernel envp, with confirmed process identity.
Only the watchdog's startup environment receives this role. A role supplies no ownership
or signal authority. If its mark becomes unreadable during the final check, the verified
discovery evidence conservatively retains the possible bound and records the reason.
Several watchdogs are all preserved on uncertainty. If the final snapshot proves every
known watchdog absent or replaced, cleanup proceeds per process. An authored command may forge the role;
that can cause withholding (a leak), never a wrong kill. Groups with no verified watchdog,
including older no-role admissions and re-sessioned marked descendants, retain per-process
cleanup: reap what can be verified and abstain individually on the rest. Fully verified
groups are reaped through the unchanged per-process identity gates. The durable sweep
receipt records each bound-preservation reason
([008 §4.2](./008-reliability-process-hygiene.md)).

The source factory accepts an optional shutdown signal. Aborting it refuses pending/new
admissions and forcefully terminates in-flight groups through the identity gate (or their still-live
watchdog after leader exit), allowing the
daemon to finish SIGTERM/SIGINT/IPC shutdown without waiting for authored command timeouts.

Koffi 3.3.7 is vendored into both `@agentmonitors/source-command-poll` and
`@agentmonitors/cli`; neither published manifest depends on `koffi` or `@koromix/*`.
Each tarball carries the JavaScript wrapper, MIT license, integrity/hash manifest and
unmodified prebuilt `koffi.node` files for `darwin-arm64`, `darwin-x64`, `linux-x64`
and `linux-arm64` (glibc only). Refresh with `node scripts/vendor-koffi.mjs` (also
`pnpm fix:vendor-koffi`). The single version constant controls all five downloads;
the script verifies each registry `dist.integrity` SHA-512 before extraction and
records each shipped file's SHA-256 and source. Offline script tests verify these
bytes and reject tampering.

Our module resolves `../vendor/koffi/load.cjs` relative to its own ESM URL or CJS
filename, identically in the source package and CLI bundle. The daemon loads it
lazily for resource-limit capture; the asynchronous launcher also loads it. The
loader allowlists the platform/architecture and, on Linux, synchronously reads
`/proc/self/maps` once before loading exactly that package's binary. Admission
requires an exact file-backed `libc.so.6` or older `libc-2.N.so` basename,
including deleted real files. Positive evidence must have an absolute filesystem
pathname. Kernel synthetic or synthetic-looking names (`/memfd:…`, `/dmabuf:…`,
`/SYSV` plus eight hex digits, `/dev/zero`, `/anon_hugepage`, `/secretmem`, and
bracketed pseudo-mappings such as `/[aio]` or `[anon:…]`) and nonabsolute/pathless
records never establish glibc. This also excludes `anon_inode:…`. Device numbers
do not determine eligibility: container overlays can use anonymous devices for
real files. Every musl-shaped name (`ld-musl-*.so.1` or `libc.musl-*`) still
refuses before native loading, even beside real glibc and on synthetic mappings.
Classification checks every slash-delimited segment and every colon/bracket-delimited
label segment, including direct `memfd:`, `dmabuf:`, `anon_inode:` and `[anon:…]`
labels. Wildcards may span these delimiters too, so punctuation inside a legal
musl name cannot hide it. Musl wildcards include CR, U+2028 and U+2029 retained in names.
Maps text cannot reliably distinguish caller labels from real paths under a
synthetic-looking root directory. Such paths cannot establish glibc, but they
cannot hide musl either. Harmless musl-shaped labels or directory segments cause
needless refusal by design; ambiguous names must never admit a non-glibc host.
Unreadable, empty, malformed or unrecognized libc evidence refuses
with `glibc is required`, including static Node builds without a mapped libc.
Neither diagnostic reports nor subprocesses supply evidence. After admission,
the native `gnu_get_libc_version` symbol provides a second consistency check.
Non-Linux platforms never read maps. `scripts/koffi-loader.test.ts` verifies
these admission and no-native-load refusals with injected mappings;
`scripts/vendor-koffi.test.ts` verifies both packaged copies and digests. Koffi's indirect entry point has
no explicit-native hook, so the refresh script makes a minimal checked shim: replace
its detect/load stanza with a factory argument, return its exports and close the
factory. This retains upstream wrapping/version checks while bypassing its native
search. The watchdog and intermediate need no native binding; they inherit the
launcher's group and already use embedded programs. Unsupported platforms or
architectures (including Windows and musl), missing or corrupt binaries fail closed
with the platform name and underlying error; no unbounded plain spawn or source
build is attempted. Koffi's build-from-source fallback does not link on macOS 27.3
with CMake 4.3.4 and Apple clang 21 (`napi_*` undefined), so nothing may rely on it;
we never trigger it.

**Excess output is drained, never a reason to kill the command** (issue #302). Both `stdout` and
`stderr` are consumed as they stream, not buffered to completion: `stdout` retains only its leading
**1 MiB** (`STDOUT_CAP_BYTES`) — the same leading bytes on every capture, so two truncated captures
of identical leading content diff as unchanged (§11.7 AC6) — and bytes past the cap are still read
off the pipe and discarded, never left to back up. `stderr` is retained independently, bounded to a
small fixed cap sized around the diagnostic tail (§11.5) rather than the full 1 MiB stdout cap, since
its only use is failure diagnostics, never diffing (§11.3). Neither cap is a kill trigger: a command that writes 50 MiB of stdout still runs to its real
completion — side effects included — and its actual exit code is reported. This replaces an earlier
implementation that used `execFile({ maxBuffer })`, which killed the child the moment either stream
crossed the cap and fabricated a synthetic zero exit code — silently discarding the real exit status
and any side effects the command had not yet completed.

**The timeout escalation targets the command's entire process tree, not just the direct child**
(issue #303). A supported command may itself invoke a shell that backgrounds a worker
(`['sh', '-c', 'sleep 30 & wait']`) or spawn its own subprocesses; killing only the direct child
would leave such descendants running after the observation is reported as timed out — a resource
leak (accumulated long-lived processes across repeated polls) and a spec violation (§11.7 requires
no orphan). Platform-specific mechanism:

- **POSIX:** each spawn runs as the leader of its own process group/session (`detached: true`); the
  timeout escalation signals the **negative PID** (`process.kill(-pid, 'SIGTERM')`, then
  `'SIGKILL'` after the grace), which targets the whole group at once.
- **Windows (retained cleanup path; command admission is refused):** there is no process-group-signal equivalent, and no reliable graceful signal for a
  non-console-attached spawned process (`taskkill` without `/F` frequently fails silently for this
  kind of child). The documented choice is `taskkill /PID <pid> /T /F` — forceful and tree-wide —
  issued at both the timeout expiry and the grace follow-up; there is no softer phase to escalate
  from on this platform.

**Every daemon-origin escalation step is identity-verified at signal time** (issue #479,
[008 §5](./008-reliability-process-hygiene.md)). The SIGTERM step's process-table read starts while
the direct child is still unreaped, so the members that read lists (pid and start time) are
confirmed as the command's group even if the command exits before the read completes; the step then
signals the group (or, if that read found the group already empty, needs no signal). The gate reads the group's membership again the moment the direct child is
reaped, which confirms processes forked after the SIGTERM step (for example a worker started by a
TERM trap just before the command exits). Through the grace period the gate keeps reading the
group's membership every 250 ms, one read at a time, until the SIGKILL follow-up starts; each
reading that still holds a confirmed member confirms every member it lists, so a TERM-ignoring
member that forks a process and later exits passes the group on to it. The SIGKILL follow-up
usually runs after the direct child has been reaped; it is sent if any confirmed member is still in
the group, and an empty group needs no signal. Only when continuity is lost (the group holds none
of the processes ever confirmed) or the process table cannot be read is the group left alone: the
step abstains and writes a warning to the daemon's stderr (the daemon log) naming the group, the
members it saw and why identity could not be confirmed. Continuity is lost when the group emptied
and its id was reused, or when, after the direct child has exited, a member forks and exits
between two consecutive readings (within one 250 ms interval plus one read; the read time grows
under load, up to the 5 s `ps` cap) while no other confirmed member is alive; in that second case
the daemon step abstains. The independent watchdog still bounds the original group. The
daemon-gate residual, and the latency the reads add to each step, are stated
in [008 §3.1](./008-reliability-process-hygiene.md). On Windows the follow-up
`taskkill` runs only while the direct child is still unreaped.

Resolution on timeout is driven by the direct child's own `exit` event, never by waiting for its
stdio streams to `close`. A descendant that inherited stdout/stderr (the `sleep` in the example
above) can hold those pipes open indefinitely even after the whole process group has been signaled;
gating resolution on stream close would hang the observation forever in that case — the failure
mode #303 fixes. A short bounded fallback (2s) applies the same principle to ordinary, non-timeout
completions, so a well-formed command can never hang this call either; a normal command's streams
close within milliseconds of exit, so this never adds latency in the common case.

The **result** of an execution is `(exitCode, stdout)`. A **nonzero exit code with output is a
valid result, not a failure** — many CLIs exit nonzero meaningfully (`grep`, linters, a task CLI
whose backing app is closed). The failure category is reserved for executions that produce no
result at all (§11.5).

On macOS, an optional durable command owner also supplies its committed life-token tuple after
`environment()` resolves. The source passes it through the private launcher configuration, not
the authored environment. The launcher opens it asynchronously with no-follow and nonblocking semantics, rejects
non-regular replacements promptly before watchdog arming, and
checks its fstat device/inode. After the watchdog is armed and the inherited resource-limit pair
is restored and verified, it clears and verifies `FD_CLOEXEC` on that one descriptor. Every failure
refuses authored exec and retains the baseline. The extra descriptor deliberately survives into
commands and ordinary shell children so the restart sweep can prove each restricted PID from its
own vnode (008 §4.2). The descriptor number is never ownership evidence; the watchdog retains its
existing environment-based proof, and Linux admission is unchanged.

### 11.3 Change-detection strategies

Mirrors `api-poll` (§4.2), substituting the local-process equivalents:

| Strategy    | Compares                                                                                        | Default |
| ----------- | ----------------------------------------------------------------------------------------------- | ------- |
| `text-diff` | Raw `stdout` strings                                                                            | Yes     |
| `json-diff` | `stdout` parsed as JSON and compared using `canonicalizeJson` from `@agentmonitors/core` (§4.2) |         |
| `exit-code` | Exit codes only; `stdout` changes are ignored                                                   |         |

`json-diff` falls back to raw text comparison when either side fails to parse, identical to
`api-poll`. `exit-code` is first-class in v1 (decision for #81's fourth open question); the broader
"predicate over the result" generalization is explicitly deferred — if it lands later, `exit-code`
becomes sugar for one such predicate, which is a compatible evolution.

As with `api-poll`, `strategy: json-diff` also selects the structural `diffText` renderer (issue
#437) — see the §4.2 note and [002 §5.2](./002-runtime-delivery.md#52-snapshots-and-diffs). This is
the fix for the observed `command-poll` case: a `gh pr list --json` monitor emitting compact
single-line JSON no longer degrades to a whole-line remove-all/add-all when one array element
changes.

Plain `json-diff` MAY set top-level `change-detection.ignore-paths` to remove noisy fields before
comparison, e.g. `ignore-paths: ['duration']` or `ignore-paths: ['$.duration']`. Paths use the same
minimal dotted grammar as §12 keyed-collection ignore paths: an explicit root (`$.field`) or bare
root-relative form (`field`), with no wildcards, array indices, filters, or recursive descent.
Top-level `ignore-paths` is valid only with `strategy: json-diff`; unknown `change-detection` keys
are validation errors so misplaced or misspelled options do not silently no-op.

`stderr` is never diffed; it is captured solely for failure diagnostics (§11.5).

### 11.4 Observation identity and stateful behavior

Mirrors `api-poll` (§4.4–4.5):

- `title` / `summary`: `"Command output changed: <objectKey>"`, with `<objectKey>` bounded per
  [§2.8](#28-an-objectkey-is-an-identity-not-a-headline). The runtime overrides the delivered
  `title` with the monitor's authored `name` when it has one ([002 §5.4](./002-runtime-delivery.md#54-event-title));
  this source title is what a **nameless** monitor falls back to, and remains the `summary` either way.
- `objectKey`: the `key` field if set, otherwise the argv joined with single spaces
  (`ofocus today --json`)
- `payload`: `{ command, exitCode, strategy, stdout, truncated }` — **never `env`**
- `snapshotText`: captured `stdout`
- `queryScope`: `{ command: <objectKey> }`
- `snapshot`: `{ command, exitCode, stdoutLength, strategy }`
- `changeKind`: `modified` (the observed object is the command's result; it is never created or
  destroyed in v1 — per-item lifecycle arrives with keyed collections, §12)

`command-poll` declares `stateful: true` (PP6). The first successful execution stores
`{ stdout, exitCode }` as `nextState` and emits nothing; subsequent executions diff against
`context.previousState` under the configured strategy.

At `high` urgency, a change with no diff yet (the first one after the source baseline) delivers the
observed stdout as the new value ([002 §9.1](./002-runtime-delivery.md#91-high-urgency)).

**A baseline belongs to one command** (_current_, issue #890). The state also records a digest of
`command`, `cwd` as configured and the `collection` block. When it differs, the next successful run
takes a new baseline and reports no output change; the health edges of §11.5 are unaffected. `env` is
not part of it, because its values are never persisted (§11.1). State saved before the digest was
recorded is compared as before, and records it. Verified:
`plugins/source-command-poll/src/index.test.ts`, "editing what is watched".

### 11.5 Failure semantics (fail-open as a health signal)

An **execution failure** is: spawn failure (`ENOENT`, `EACCES`, …), lifetime-bound arming failure, shutdown cancellation, or `timeout` expiry. Per #81's
framing, a failure is information, not something to silently swallow — but it must not spam.

- On failure, prior state is **kept** (no re-baseline, no state loss) — identical in spirit to how
  `api-poll` treats an unreachable endpoint and `incoming-changes` treats a broken repo (§6.5).
- The source tracks `health: 'ok' | 'failing'` in its state and emits an observation only on the
  **transition edge**, not on every failing tick:
  - `ok → failing` (or first-ever run fails): one observation, `title:
"Command failing: <objectKey>"`, `payload: { command, error, stderrTail }`.
  - `failing → ok`: one observation, `title: "Command recovered: <objectKey>"`. If the recovery
    result also differs from the pre-failure baseline under the configured strategy, the ordinary
    output-changed observation is emitted **as well** (two observations on that tick).
- Both observations **MUST** set `health` (`'failing'` or `'recovered'`), so the monitor's `shape` and
  `payload` transform, which are written for the command's output, do not apply to them.
- A failing first run establishes **no baseline**; the first successful run after it baselines
  silently as usual.

**What this rule buys:** a tool that is closed for three hours produces exactly two signals
(failing, recovered) rather than 36 failure events at a 5-minute interval — and cannot mask the
output change that happened while it was down.

**Diagnostics** ([§2.9](#29-execution-reports-and-source-health-current)) treat more as failing than
delivery does. A nonzero exit is still a result for change detection, but the execution report marks
it `failed` unless the strategy is `exit-code`.

The result's `failure`, which records the run as `errored`, is set only when there is no usable
result: the command could not be spawned or armed, timed out, or was ended by a signal. It is set on
every such run, including each one while `health` stays `failing`. A keyed-collection run that exits
nonzero and prints no JSON has no usable result either: it rejects, naming the exit status. Any other
nonzero exit is **not** a failure, with or without output, because commands such as `grep` or `diff`
exit nonzero on purpose. Its batch history row keeps `exitCode`, which `monitor explain` shows, and
`describeHealth` answers `warning`. `describeHealth` answers `failure` while `health` is `failing`.

A run that daemon shutdown cancels, or refuses to start, produces no result: `observe()` rejects with
an error named `ObservationCancelledError`, and the runtime records nothing, leaving state and the
last outcome as they were ([§2.9](#29-execution-reports-and-source-health-current)).

### 11.6 Trust model for local execution

Running an arbitrary local command is a higher-trust action than an HTTP GET (#81's third open
question). The decision is in two parts:

**v1 (normative):** `command-poll` executes without an interactive acknowledgment step. A
`MONITOR.md` is workspace-resident configuration in the same trust class as `package.json` scripts,
git hooks, or `.claude` hooks: anyone who can write it into the workspace can already achieve
arbitrary execution through those channels, and the daemon already scopes evaluation to the
workspace it was started for. Adding a prompt here would be security theater that taxes the
legitimate path.

**Target (designed, deferred):** a **command-acknowledgment ledger** for hosts that want explicit
gating. Sketch: the runtime computes `commandFingerprint = hash(argv ‖ cwd ‖ env-keys)`; a monitor
whose fingerprint is not in the persisted ledger does not execute — it surfaces as `blocked:
awaiting-acknowledgment` in `scan`/`status` output, and an explicit CLI act
(`agentmonitors monitor approve <id>`) records the fingerprint. Any edit that changes the
fingerprint re-blocks. This composes with v1 (an empty-ledger-means-allow default preserves v1
behavior) and is the right shape **if** multi-tenant or untrusted-workspace hosting ever matters.
It is not scheduled; it exists here so the v1 decision is visibly a decision, not an omission.

### 11.7 Validation implications

Source-level tests verify, beyond the §10 generic items (verified:
`plugins/source-command-poll/src/index.test.ts` unless noted; the acceptance-criterion labels are
issue #86's AC1–AC7):

- A shell-metacharacter argv element (`['echo', '$(whoami); rm -rf /tmp/x']`) is passed through as a
  **literal argument** — the output contains the metacharacters verbatim, proving no shell is
  involved (AC1: _"passes shell metacharacters through as a literal argument"_).
- Baseline run emits nothing; an output change under each strategy emits exactly one observation;
  `exit-code` ignores stdout-only changes; `json-diff` ignores key reordering (AC2: the
  _"baseline and change-detection strategies"_ describe block).
- Top-level `change-detection.ignore-paths` removes noisy fields before plain `json-diff`
  comparison, and unrelated stable-field changes still fire (AC2: _"json-diff: top-level
  ignore-paths removes noisy fields before comparison"_).
- A nonzero-exit result with changed output **is** diffed and reported (nonzero ≠ failure) (AC3:
  _"reports a changed nonzero-exit output as an observation"_).
- Spawn failure and timeout each: keep prior state, emit exactly one `ok → failing` observation, stay
  silent on subsequent failing ticks, and emit `failing → ok` on recovery (AC4: the
  _"transition-edge failure semantics"_ describe block).
- `env` values appear in the child's environment and in **no** persisted artifact (payload, snapshot,
  state row) (AC5: _"passes env to the child but excludes the env config from all persisted
  artifacts"_).
- Output exceeding the 1 MiB cap sets `truncated: true` and still produces stable diffs (two
  truncated captures of identical leading content do not report change) (AC6: _"marks truncated and
  produces stable diffs across identical leading content"_).
- Excess output on either stream never kills the command (issue #302): a command that writes past
  the stdout cap still performs a side effect _after_ the overflow and reports its real, nonzero
  exit code (_">1 MiB stdout: a marker side effect after the overflow still lands, and the real exit
  code (7) is reported"_); a command that writes past stderr's independent cap with only a small
  stdout still reports intact stdout and the real exit code (_">1 MiB stderr with small stdout:
  stdout is captured intact and the real exit code is reported"_); a command exceeding the cap on
  **both** streams simultaneously behaves the same way (_"simultaneous large stdout and stderr: both
  are drained and the real exit code is reported"_); and a command that keeps writing well past both
  caps still resolves promptly rather than hanging the tick (_"a command that keeps writing far past
  the cap on both streams still resolves promptly"_) — all four verified in the _"drains excess
  output without killing the process"_ describe block.
- `timeout` kills a hung child within the grace period and leaves no orphan process (AC6: _"a
  timed-out child leaves no orphan (killed within the grace window)"_, mirroring the daemon-test
  no-orphan discipline).
- `timeout` kills the command's **entire process tree**, not just the direct child, and does so
  without hanging on a descendant that inherited stdout/stderr (issue #303: _"timed-out sh -c
  descendant is fully terminated"_ — `sh -c 'sleep 30 & wait'`, the supported shell-pipeline idiom
  from §11.1, leaves no live descendant, verified by PID rather than process-tree membership since
  an orphan is reparented away from the test process the instant its true parent dies). The same
  guarantee is verified end to end through a live `daemon run` subprocess and a real `daemon stop`
  (verified: `apps/cli/src/commands/cli.integration.test.ts` — _"a live daemon kills a backgrounded
  sh -c descendant on tick timeout, and shutdown leaves it dead"_), so the no-orphan property holds
  not just per-call but across the daemon's own shutdown.
- A real SIGKILLed daemon leaves no live original-group command or descendant past timeout
  plus grace, including closed command stdio. SIGTERM and SIGINT shutdown leave no in-flight
  child alive (`apps/cli/src/commands/daemon-restart-sweep.integration.test.ts`).
- Watchdog timer registration precedes authored work; launcher/timer failure prevents authored
  side effects and produces failing health. Restricted PATH requires no timeout/mkfifo utility,
  arming yields to the event loop, and PID/argv/mark/exit status remain intact
  (`plugins/source-command-poll/src/self-bound.test.ts`).
- Native stdout/stderr writers drain 8 MiB without EAGAIN, and a piped-stdin admission fixture
  blocks until delayed input arrives (`stdio-semantics.test.ts`, Perl required). Real native
  flag priming verifies restoration on all three descriptors without losing append mode;
  failed status reads, writes, read-backs and retained nonblocking flags prevent authored
  side effects and preserve the baseline (`self-bound.test.ts`).
- Process-global test instrumentation and environment changes restore from teardown hooks even
  if an awaited observation times out; in-test `finally` is not the sole restoration path.
- Registration + the `init --type command-poll` template + `validate` accepting/rejecting a
  `command-poll` monitor are covered at the CLI layer (AC7: verified:
  `apps/cli/src/commands/cli.integration.test.ts` — _"scaffolds a command-poll monitor that passes
  validate"_, _"rejects a command-poll monitor missing `command`"_, _"accepts a well-formed
  command-poll monitor"_, _"rejects unknown command-poll change-detection keys"_).

### 11.8 Upstream branch recipe

`command-poll` is the source-agnostic way to watch remote branch tips because it can poll the remote
without teaching the core runtime any git-specific API:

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

The command's stdout is the watched value, so `text-diff` fires when the remote reports a different
SHA for the ref. `git ls-remote` contacts the remote directly and does not fetch or mutate local
refs. Local status/ref commands such as `git status`, `git status -sb`, or
`git rev-parse origin/main` are not equivalent remote-ahead checks: they inspect local working tree
state or local remote-tracking refs, which can stay stale until `git fetch` or `git pull`.

The `incoming-changes` source remains the right fit for local post-pull/post-merge provenance checks
touching paths (§6): it reacts after the workspace commit graph advances, not when the remote first
advertises a new commit.

The `init --type command-poll` scaffold uses this recipe so a newly generated monitor does not
silently become a local-only status check when the author's intent is upstream branch monitoring.

### 11.9 PR-alerting recipe: reviewer and author roles

> **Status: current — shipped** (issue #444). Scaffolded by
> `agentmonitors init --type pr-review` and `--type my-prs`; see
> [005 §2](./005-cli-reference.md#2-init--scaffold-a-monitor).

Pull-request alerting has two distinct audiences, and conflating them produces a monitor that is
wrong for both:

| Role     | Preset      | Watches                                                   | Urgency |
| -------- | ----------- | --------------------------------------------------------- | ------- |
| Reviewer | `pr-review` | Undecided, non-draft PRs in this repo, excluding your own | `high`  |
| Author   | `my-prs`    | Your own PRs that need something from you                 | `high`  |

Both are `command-poll` + `json-diff` over `gh pr list`.

#### Repository auto-scoping

**Neither preset carries a `--repo` flag, and this is load-bearing — but `gh` does NOT resolve the
repository from wherever the monitor happens to live.** `gh` resolves the repository from its process
working directory, and that working directory is `command-poll`'s effective `cwd` (§11.1). A daemon
launched from `$HOME`, from a different repository, or from any directory other than this project's
root would therefore make `gh` silently resolve a different repository's PRs — and since `gh` exits 0
either way, nothing surfaces the mistake (issue #444 review, finding 1).

Neither preset's frontmatter carries an explicit `cwd:` (issue #444 review, finding 826, superseding an
earlier revision of both this section and `init.ts` that baked in an absolute `process.cwd()` at
scaffold time). §11.1 now resolves an **omitted** `cwd` against the runtime workspace/config root for a
project monitor, the same base `file-fingerprint` already resolves a relative `cwd`/`globs` against
(§3) — a root the daemon derives fresh on every tick from wherever `MONITOR.md` was found, never a value
baked into the file. Baking in an absolute path broke on the very first tick after the project was
relocated or shared to a different checkout path (a scaffolded `MONITOR.md` can be committed and shared,
same as any other project file); resolving it at runtime instead means the scaffolded file has no
project-root-shaped state to go stale. The author preset applies the same auto-scoping rule to identity:
`--author @me` resolves against the current `gh` authentication rather than a baked-in login. The
reviewer preset resolves the same identity explicitly, via `gh api user --jq '{login}'`, to exclude the
current user's own PRs from the review queue (see "The two presets must not overlap" below).

#### Field selection is what makes the transitions observable

`json-diff` fires on any semantic change to the command's stdout, so the `--jq` reduction — not the
diff strategy — decides which real-world events become interrupts.

`pr-review` projects each PR to `{number, headRefName, author}`. `title` is deliberately NOT projected
(PR #446 review, thread `discussion_r3617759355`): it is mutable presentation data, and `json-diff` fires
on any change to the WHOLE diffed payload, including a field mutating on an entry that is already, and
remains, a member — a retitle would otherwise re-fire the `high`-urgency interrupt for a PR nothing
actually happened to. `reviewDecision` is **not** carried as a field either — it decides membership
instead: a PR stays in the set while its decision is empty or `REVIEW_REQUIRED`, **or** while the
resolved identity's own `login` is still listed in `reviewRequests`, **or** — only under the default
scope — `reviewRequests` still lists a pending team request (PR #446 review, thread
`discussion_r3617759232`: `reviewDecision` is a repository-wide, branch-protection-derived verdict, so a
multi-approval repository can show `APPROVED` once ONE reviewer approves while THIS viewer's own request
is still outstanding — `reviewRequests` is the per-viewer signal that keeps the PR visible in that case).
The team-request clause is a distinct, necessary addition (PR #446 review, thread
`discussion_r3624050268`): `reviewRequests` is a union that includes `Team`/`EnterpriseTeam` entries,
which expose a team `slug`/`name` rather than a `login` — `gh` never expands a team request out to
individual member logins in this field, even though `--search review-requested:@me` itself does resolve
team membership when selecting which PRs to fetch. A plain `.login == $me` check can therefore never
match a team-requested PR, so a `reviewRequests` entry lacking a `login` field is treated as a
still-pending team request relevant to this viewer — **but only while the active `--search` scope is
still the default `review-requested:@me`** (PR #446 review, thread `discussion_r3624450049`): this
scaffold also ships `label:needs-review` and an unscoped search as supported alternatives (see
"Reviewer scoping is workflow-dependent and therefore selectable" below), and under either of those the
fetched `reviewRequests` can name a team the viewer is not even on — the fetch is no longer what
established relevance, so the same login-less entry no longer implies "this viewer's team". The scope
comparison and the `--search` argument itself both read one shell variable
(`search='review-requested:@me'`, editable in place — see the scaffold's REVIEWER SCOPING comment), so
switching scopes keeps the two in lockstep without a second edit. So a decision landing removes the PR
(one benign fire) rather than churning a value inside the set, EXCEPT when this viewer's own direct
request, or (under the default scope) team-based request, is still open. Filtering also drops drafts,
`changeset-release/*` heads (the release/Version PR is never agent-reviewable), PRs authored by the
current `gh` identity (see "The two presets must not overlap" above — this, not `--search`, is the
clause that keeps `pr-review` and `my-prs` disjoint), and PRs with failing CI. Reviewer scoping (which
PRs among those authored by _someone else_ actually need **your** review) is a separate, configurable
`--search` qualifier — `-author:@me`/`review-requested:@me` are each wrong for some workflow (see
"Reviewer scoping is workflow-dependent and therefore selectable" below for the full set of alternatives
and why). The default is `review-requested:@me`. Because drafts are filtered rather than reported, "a
draft was marked ready" surfaces as the PR _appearing_ in the set. `updatedAt` is deliberately excluded:
including it would fire on every push and comment.

The current identity is resolved via `gh api user`, a bare endpoint with no repository context to infer
a host from — it defaults to `github.com` even when the daemon runs from inside a GitHub Enterprise
checkout, which would either fail outright on GHES or, worse, compare a dotcom login against Enterprise
PR authors that can never match, silently readmitting the current user's own PRs into the queue (PR #446
review, thread `discussion_r3617759108`). The fetch therefore first asks `gh repo view` — which DOES
resolve host from the working directory, the same mechanism `gh pr list` itself relies on for repository
scoping — for the current repository's URL, extracts its host, and passes it explicitly via
`gh api user --hostname`.

`my-prs` fetches **three separate** `gh pr list` calls — `--state open --limit 1000`, `--state merged
--search "merged:>=$cutoff" --limit 1000`, `--state closed --search "closed:>=$cutoff -is:merged" --limit
1000` — rather than one `--state all --limit N` call, and unions the three raw arrays before reducing
(issue #444 review, finding 989). Keeping merged and closed PRs in the combined result is what makes
their terminal state **nameable**: "merged, clean up the branch" and "closed unmerged, find out why" are
different instructions, and `--state open` alone collapses both into an indistinguishable disappearance
— exactly the trap the issue's acceptance criteria call out.

A single `--state all --limit N` call was tried first and rejected: `--limit` applies to a
**newest-created-first** list, and under `--state all` merged/closed history consumes slots from the
SAME window as open PRs, so a still-open PR could age out of the query entirely — after which its CI
going red would produce no event, silently, until the PR happened to re-enter the window (or never, on
a repository that keeps merging). Observed live on an active repository, terminal rows held 15 of 20
slots at `--limit 20`; widening the shared limit only moves the same failure threshold further out, it
does not remove it. Three separate calls fix this structurally rather than statistically: each state
gets its OWN `--limit`, so open coverage can never be displaced by terminal volume. **Open coverage is
`--limit 1000`** (issue #444 review, finding 989's follow-up: `--limit 30` still evicted an older
still-open PR once an author had more than 30 concurrently open). `gh pr list --limit` auto-paginates
past its 100-per-page GraphQL cap, so a value this large is, for any workflow a single human or agent
author could actually sustain, complete coverage of every open PR they have — but it is deliberately
**not** claimed as a mathematical guarantee: an author with more than 1000 simultaneously open PRs (not
a realistic operating point for this preset) would still see the oldest evicted, same failure shape at a
vastly higher threshold (PR #446 review, 21:43 round: this residual gap is real and knowingly not
re-solved here).

**Terminal coverage (`merged`/`closed`) is scoped by a `merged:`/`closed:` search date range, not by
`--limit` plus creation-order** (PR #446 review, thread `discussion_r3617759463`). Without `--search`,
`gh pr list` orders newest-**created**-first — not newest-merged/closed-first — so an older PR (created
long ago, merged or closed only just now) can sit behind however many newer-CREATED terminal PRs exist
and never be fetched within a fixed `--limit`, silently missing it from the 6-hour terminal window this
preset advertises. The fetch instead computes `cutoff` (now minus the terminal window, once per tick,
portably: it tries GNU `date -d @epoch` and falls back to BSD/macOS `date -r epoch`) and scopes each
terminal call directly to `merged:>=$cutoff` / `closed:>=$cutoff`, independent of creation order or
volume. Passing `--search` also changes `--state closed`'s own semantics: `gh` then routes the request
through GitHub's search API, whose `is:closed` qualifier — unlike the plain GraphQL `states: CLOSED` enum
`--state closed` uses alone — matches merged PRs too, so the closed call's search string explicitly adds
`-is:merged` to keep that lane exclusively unmerged closures (the merged call needs no equivalent
exclusion).

Each terminal call's own `--limit` is **1000**, matching the open-PR `--limit`'s "complete coverage
for any realistic workflow, not a mathematical guarantee" rationale (PR #446 review, thread
`discussion_r3624050272`): the date-range `--search` fixes which 6-hour window is queried, but the call
itself was still capped at 100 rows, so an author who merged or closed more than 100 of their own PRs
inside that single window would still silently lose the oldest of them. Raising the bound to 1000
matches the open-PR threshold's reasoning exactly — not a realistic operating point for this preset —
without pretending either bound is a mathematical guarantee.

The three arrays cannot overlap on a real repository (a PR is never simultaneously `OPEN`, `MERGED`, and
`CLOSED`), so the union needs no deduplication in production; the reduction's `unique_by(.number)` is
defense-in-depth only (`apps/cli/src/commands/pr-alerting-presets.test.ts` covers the eviction fix
directly: a still-open, ci-failing PR stays visible behind 99 newer merged PRs, which the single-call
design would have evicted).

Each PR is then reduced to a single `needs` verdict and **dropped entirely when it is `none`**:

- `merged` / `closed` — terminal, and **time-bounded to 6 hours** after `mergedAt`/`closedAt`.
  Terminal state is briefly actionable (delete the branch, close the issue) and then it is history.
  Bounding by time rather than letting terminal rows accumulate until they fall out of `--limit` is
  what makes the drop-off predictable: without it every new merge evicts an older terminal row from
  the window and emits a spurious removal diff, which at `high` urgency is a spurious interrupt. The
  bound reads `mergedAt`/`closedAt`, never `updatedAt`, so a post-merge comment cannot silently
  extend it. Terminal entries also carry no `failingChecks`/`reviews`/`commentCount`, so post-merge
  activity cannot churn them.

  Neither timestamp is emitted into the payload. **Any timestamp left in the diffed output changes on
  essentially every poll and fires continuously** — the filter reads it and discards it. Because
  `fromdateiso8601` errors outright on fractional seconds, the query strips them and treats an
  unparseable timestamp as _current_ (fail-open: a stale row beats a missed merge alert).

- `ci-failing` — a failing entry in `statusCheckRollup`; `failingChecks` names them.
- `changes-requested` — blocking review feedback.
- `draft` — an open draft. Encoding draft as _membership_ rather than as a diffed `isDraft` field is
  what keeps both directions firing: `false → true` enters the set, `true → false` leaves it.

A green, non-draft, undecided open PR is `none` and never enters the payload, so an ordinary CI run
(queued → running → passing) produces no event at all.

Supporting fields on non-terminal entries: `failingChecks` (the sorted names of **failing**
`statusCheckRollup` entries — both `CheckRun` `conclusion` and legacy `StatusContext` `state`), a
per-reviewer `{by, state, at}` list from `latestReviews` (`at` is `submittedAt`, sorted along with `by`
and `state` so a second review from the same reviewer landing in the same state — e.g. a repeat
`CHANGES_REQUESTED` with a new blocker — still changes the reduced entry and diffs, instead of silently
matching the prior poll), and an issue-comment count, so further feedback on a PR _already_ needing
changes still diffs. The count excludes the author's own comments (compared against `author.login`, an
extra fetched field) and bot comments (`login` ending `[bot]`, the GitHub convention for bot accounts) —
without that filter, the author replying to their own PR or a bot posting a status comment would
increment the count and re-fire the high-urgency interrupt for activity that carries no new feedback.
`gh pr list` exposes no review-thread data, so inline thread replies that do not move `reviewDecision`
are not visible at all.

Collapsing `statusCheckRollup` to a single `PASSING`/`PENDING`/`FAILING` verdict was considered and
rejected: it is quieter than the raw array but reintroduces churn one level up, firing twice on every
ordinary push (`PASSING → PENDING → PASSING`) even when CI never breaks. Reducing to failing check
_names_ stays silent across that whole cycle and names the failing check in the delivered event.

`reviewDecision` is the **empty string**, not `null`, when GitHub has no decision, so a
`(.reviewDecision // "NONE")` coalesce is a silent no-op; both presets compare against `""`
explicitly.

#### Reviewer scoping is workflow-dependent and therefore selectable

A reviewer queue must answer "which PRs need **my** review", not "which PRs exist". An unscoped query
is wrong twice over: it alerts on work the reviewer does not own, and unrelated rows consume the
30-row window and can hide an actual request.

**There is no single filter that is correct for every workflow**, so the scaffold ships a documented
default plus ready-to-uncomment alternatives, each with the case it applies to:

| `--search` scope       | Correct for                                                                                                                                          | Returns nothing when                                           | Pending team requests keep an already-decided PR visible?                     |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `review-requested:@me` | **Default.** Teams with explicit review requests. Includes team-assigned requests — GitHub expands a team request to its members for this qualifier. | Solo maintainer; or author and reviewer are the same identity. | Yes — the fetch itself already scoped `reviewRequests` to the viewer's teams. |
| `-author:@me`          | "I review everyone else's work."                                                                                                                     | Every PR is authored by you.                                   | No — see below.                                                               |
| `label:needs-review`   | Label-driven review handoff.                                                                                                                         | The label is not applied.                                      | No — see below.                                                               |
| (empty)                | Small repo where you review everything.                                                                                                              | Never — but unrelated PRs consume the window.                  | No — see below.                                                               |

Measured against this repository: unscoped returns 6 open PRs, `review-requested:@me` returns 0, and
no open PR carries a requested reviewer — because PRs are opened and reviewed under one identity and
GitHub does not permit requesting review from yourself. The same cause makes `-author:@me` empty here.
Label-driven scoping is the only one that works in that case.

**The last column matters because the team-request clause above is scope-conditional, not
unconditional** (PR #446 review, thread `discussion_r3624450049`). `reviewRequests` is only guaranteed
to name teams the viewer belongs to when the fetch itself was scoped by `review-requested:@me` — under
any of the three alternatives, a fetched PR's `reviewRequests` can list a team the viewer is not on at
all, so treating every login-less entry as "this viewer's team" would wrongly keep an unrelated,
already-`APPROVED` PR in the queue. Switching `search=` away from the default therefore also narrows
membership to the direct-login and undecided/failing-CI clauses; a pending team request alone no longer
keeps a decided PR visible.

**The empty case is silent**, and that is the residual risk: a mis-scoped filter is indistinguishable
from "nothing needs review", the same silent-degradation class as a monitor that never fires. The
scaffolded body therefore names it prominently and gives the exact command to check
(`gh pr list --state open --search "review-requested:@me"`). A stronger guard — `validate` or
`monitor test` warning when the configured scope returns zero rows on a first run — needs support in
those commands and is **not** implemented here; it is the natural follow-up.

#### The two presets must not overlap

Shipping two presets a user may enable together makes issue #441's measured interrupt-multiplier
reproducible by construction: two monitors watching overlapping state deliver separate alerts, in
separate turns, for one real event — across a 5-PR merge train that was ~15 interrupt/ack round-trips
describing work the session had just done itself.

**The server-side `--search` scope is NOT what makes this hold** (PR #446 review, thread
`discussion_r3615190027`, following on from `discussion_r3611245632`/`discussion_r3611245636`). An
earlier revision relied on it: `review-requested:@me` cannot match a PR you authored, since GitHub
forbids requesting review from yourself, so under the _default_ scope `pr-review` and `my-prs`
(`--author @me`) held disjoint PR sets. It did **not** hold under the label-driven or unscoped
alternatives this same scaffold ships as ready-to-edit options — the ones required when author and
reviewer share an identity — so a PR you authored yourself could enter `pr-review`'s payload too, and a
single CI transition on it then diffed on **both** independently-scheduled monitors in the same tick:
one dismissible "no longer review-ready" removal from `pr-review`, one actionable entry into `my-prs` —
issue #441's interrupt-multiplier, reproduced by construction for anyone who followed this file's own
label-driven guidance.

**Disjointness now lives in the payload filters instead, and holds permanently, not just at a
snapshot.** `pr-review`'s `--jq` reduction resolves the current `gh` identity once per tick
(`gh api user --jq '{login}'`, joined by `&&`) and drops any PR whose `author.login` matches it —
_before_ any other filter runs, regardless of `--search`. Authorship of a PR never changes, so a PR you
authored can never belong to `pr-review`'s payload on ANY tick, under ANY scope; it can only ever belong
to `my-prs`. The two memberships now partition by **role first, then readiness**:

| PR state                    | `pr-review` (not authored by you) | `my-prs` (authored by you) |
| --------------------------- | --------------------------------- | -------------------------- |
| green, non-draft, undecided | ✅ review it                      | —                          |
| failing CI                  | —                                 | ✅ `ci-failing`            |
| changes requested           | —                                 | ✅ `changes-requested`     |
| draft                       | —                                 | ✅ `draft`                 |
| approved / decided          | —                                 | —                          |
| merged / closed (within 6h) | —                                 | ✅ `merged`/`closed`       |

Because a PR is a member of exactly one preset's role partition for its entire lifetime, **no PR can
ever cross between the two payloads.** A PR that leaves `pr-review` (reviewed, merged, closed, pulled
back to draft) was never eligible to enter `my-prs`, and vice versa; only its readiness within its own
preset's payload changes. This closes what an earlier revision of this section documented as an
"accepted residual" — a single CI failure or merge producing one diff on each monitor in the same tick —
which is no longer reachable under any scoping model, not merely reduced.
`apps/cli/src/commands/pr-alerting-presets.test.ts` pins this directly: a red, undecided PR authored by
the current identity is claimed by `my-prs` only, under every state in the readiness table above, across
a same-PR CI-failure transition that an earlier revision's regression test showed firing on both
monitors.

A second, independent clause keeps `pr-review` itself correct for the (more common) case of a PR
authored by someone else: it **excludes PRs with failing checks**. A red PR by a third party is not
review-ready — it belongs to its author, who (if using this same daemon) sees it under their own
`my-prs`, not this reviewer's. Measured directly: before this clause, PRs `[1, 2]` were in `pr-review`
while `[2, 3, 4]` were in `my-prs`, overlapping on 2; after, `[1]` and `[2, 3, 4]` are disjoint.

#### Membership, not full state — and why both presets are `high`

Both presets emit a **membership set**: a PR appears only while it needs something from its audience,
and its reason is the entry's `needs` field. Diffing membership rather than full state is what
suppresses benign traffic — an ordinary CI run never changes the set, so it produces no event.

That filtering is the **precondition** for `high`, and `high` is **required** here for two reasons
established in the field rather than by reasoning (issue #444):

1. **`normal` reminders are coalesced-until-acknowledgment** ([002 §9.2](./002-runtime-delivery.md)).
   The implemented guard is `normalPending.length === unreadNormal.length` — _every_ unread normal
   event must be unclaimed for the coalesced reminder to fire, so one claimed-but-unacked normal event
   from **any** monitor suppresses it for **all** of them. In an active session that is nearly always
   true, making a `normal` PR monitor structurally unreliable exactly when its audience has been
   working. Observed live: three `monitor_events` materialized correctly while delivery was suppressed
   on all four lead sessions, so the author was never told CI had failed.
2. **`normal` carries no event body mid-session** ([002 §9.2/§9.3](./002-runtime-delivery.md)). Normal
   and low deliver a generic reminder with an empty `events` array; bodies arrive only at recap. An
   author needs to know _which_ PR broke and _how_ while still working.

**Not every fire is actionable, and the presets do not claim otherwise.** `json-diff` is symmetric, so
an entry _leaving_ the set diffs exactly like one entering it: CI going green, a review answered, a
draft marked ready, and a terminal PR aging out of the recency window each fire once. These are
one-per-resolved-item confirmations rather than a storm, and both monitor bodies name them explicitly
so they are cheap for an agent to dismiss.

The rule this yields for any `json-diff` monitor: **`high` is defensible when the payload is filtered
so that entering transitions are actionable far more often than not, and every _leaving_ transition is
a cheap, explicitly-named confirmation rather than a storm.** This is deliberately not stated as an
absolute "every entering transition is actionable" — `my-prs` has one documented exception: a PR
**opened directly as a draft** enters `needs: draft` exactly like a ready PR pulled back to draft does
(both are `false -> true`, or an entering-membership transition on the very first tick), and
`command-poll`'s stateless `json-diff` polling carries no history that would let the reduction tell
"the author's own deliberate first action" apart from "someone pulled a decided PR back." This one is
accepted rather than engineered around: the alert is not spurious (there IS a new open draft an author
might otherwise forget), only differently urgent than the phrasing implies, and the `my-prs` body
already tells the author how to disambiguate ("if you did not just put it there, someone pulled it
back"). `apps/cli/src/commands/pr-alerting-presets.test.ts` pins this as a characterization test rather
than leaving it unasserted, so a change to the reduction's `draft` handling cannot silently drift from
this documented shape. The residual leaving-transitions (a resolved item confirming its own departure)
are the unavoidable cost of a symmetric diff; the design goal is to bound them to one per resolved item,
not to zero.

#### Degradation when `gh` is unusable

A missing, unauthenticated, or wrongly-located `gh` must not degrade into a silent baseline. Both
presets wrap the query in `sh -c` and, on `gh` failure, write a remedy to stderr and terminate
themselves with `kill -TERM $$`.

The signal is deliberate. §11.2/§11.5 classify a nonzero exit _with output_ as a normal result, so a
plain `exit 1` would let the first tick record the error text as the baseline and never fire again.
Termination by signal is classified as an execution **failure**, which per §11.5 emits
`Command failing: <key>` on the very first tick, carries the remedy in the observation's
`stderrTail`, preserves any prior baseline instead of re-baselining onto garbage, is edge-triggered
(a persistently broken `gh` does not interrupt every tick), and emits `Command recovered: <key>` once
`gh` works again. `$$` targets the `sh` process itself — never `-$$`, which would signal the whole
process group.

The wrapper takes three further precautions the shell alone can silently violate:

- **`unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN GH_REPO`** scrubs five
  inherited overrides, once, before any `gh` call the script makes. `GH_TOKEN`/`GITHUB_TOKEN` each give
  unconditional precedence over keyring/`gh auth login` credentials on `github.com`, so a daemon process
  with either exported (a common shell-startup leftover) would make `@me` — and therefore both presets —
  silently resolve against the wrong identity, with `gh` exiting 0 either way (issue #444 review, finding
  2). `GH_ENTERPRISE_TOKEN`/`GITHUB_ENTERPRISE_TOKEN` are the exact GHES-host equivalent (`gh help
environment`): they take the same unconditional precedence whenever the resolved host is a GitHub
  Enterprise Server, so leaving either set would recreate the identical silent-wrong-identity failure on
  any enterprise checkout (PR #446 review, thread `discussion_r3624050247`) — scrubbing only the
  dotcom pair would have left that host class exposed. `GH_REPO` overrides which repository
  `gh pr list` targets outright, which would silently defeat the working-directory-based repository
  auto-scoping above. `unset` rather than `env -u` per invocation is what makes the scrub apply
  uniformly across `my-prs`'s multi-call fetch (see "Open-PR coverage is fetched separately from
  terminal history" below): `env -u ... cmd1 && cmd2` would only wrap `cmd1`, leaving `cmd2`/`cmd3`
  exposed to a leaked override.
- **`jq` is validated as an explicit runtime dependency, not merely assumed present.** The `--jq`
  reduction stage (below) shells out to a second binary distinct from `gh`; before either preset's
  fetch runs, the wrapper checks `command -v jq` and, if absent, surfaces the same loud
  `Command failing: <key>` remedy `gh` failures use — now naming `jq` alongside `gh` as a required
  install — rather than letting a bare `jq: command not found` (which pointed only at fixing `gh`,
  misleading an author who already has `gh` installed and authenticated) reach the daemon (PR #446
  review, thread `discussion_r3624050282`). 005 documents `jq` as a required prerequisite alongside the
  GitHub CLI for the same reason.
- **`--jq` runs as a separate `jq -sc` pipeline stage over the fetch's raw stdout, not as a `gh --jq`
  flag.** This is what lets `my-prs`'s fetch be more than one `gh` call: `-s`/`--slurp` folds however
  many top-level JSON arrays the fetch printed into one array-of-arrays, and the reduction always opens
  with `add` to flatten it back to a single array of PRs — for `pr-review`'s single-call fetch this is a
  no-op (`[[...]] | add == [...]`), so the reduction bodies are unchanged from when they ran as
  `gh --jq`.
- **Only the failure branch's redirect sees `gh`'s stderr.** The success path's `raw=$(...)` captures
  stdout alone; a one-time `gh` warning or `GH_DEBUG` chatter on an otherwise-successful run therefore
  can never leak into the diffed JSON, which would otherwise degrade `json-diff` to a raw-text
  comparison of the polluted string (issue #444 review, finding 5). Stderr is redirected to a temp file
  created with `mktemp` (private, mode 0600, collision-proof — no predictable PID-based path for a
  shared `/tmp` to pre-seed with a symlink) and removed by an `EXIT` trap rather than an explicit
  `rm -f` on each branch, so cleanup also survives the `kill -TERM $$` self-signal above and an
  external `SIGTERM` from `command-poll`'s own timeout escalation (§11.2/§11.7) — a shell with no trap
  for a given signal still runs its `EXIT` trap for it, per POSIX. `SIGKILL` cannot be trapped by any
  shell, so that is the one escalation step a stale file can still survive.

#### Follow-up

A first-class `source-github-pr` plugin that models PR transitions semantically — rather than diffing
reduced `gh` JSON — is the north star, and would also expose review threads. These presets deliver
the capability without it.

### 11.10 Non-goals (v1)

- No domain-specific source code (OmniFocus, git, gh, …) in this repo — those are `MONITOR.md`
  consumers of `command-poll`.
- No `watch()` (long-lived `--watch`-style child); `observe()` per tick only.
- No mtime/file-based "did anything change?" pre-gate, and no monitor chaining as a polling
  optimization — both rejected in #81 with reasoning this spec adopts: the gate signal is over-broad
  (backing files are touched by sync/housekeeping, not just relevant edits), the content diff still
  does the real suppression work, and dependency edges between monitors contradict the
  independent-monitors model (PP3). The principled cost optimization, if poll cost ever bites, is
  the cursor protocol (§13).

## 12. Keyed-Collection Change Detection

> **Status: current — shipped** (PP7). The generic companion to §11 applies equally to `api-poll`
> and `command-poll`. The per-object diff is implemented **once** as a shared, exported core helper
> (verified: `libs/core/src/observation/keyed-collection.ts`, exported from
> `libs/core/src/index.ts`) and consumed by **both** sources (verified:
> `plugins/source-api-poll/src/index.ts`, `plugins/source-command-poll/src/index.ts`) — the
> create/modified/descoped semantics are identical across the two, so sharing avoids divergence.
> Proven by `libs/core/src/observation/keyed-collection.test.ts` (the §12 semantics), per-source
> integration tests in each plugin's `index.test.ts`, and the `validate` BP3-rejection tests in
> `apps/cli/src/commands/cli.integration.test.ts`.

A third `change-detection` mode treating output as a **collection of keyed objects** rather than
one blob:

```yaml
change-detection:
  strategy: json-diff
  collection:
    path: '$.tasks' # where the array lives in the parsed output
    key: 'id' # field whose value is the per-object identity
    ignore-paths: ['$.fetchedAt'] # optional: paths excluded before comparison
```

Semantics:

- The output is parsed (JSON in v1; the `collection` block is invalid under `text-diff`/`exit-code`
  and MUST be rejected by scope validation).
- Each element of the array at `path` becomes a tracked object with
  `objectKey = <monitor-objectKey>#<key-value>`.
- Per-object observations are emitted with the existing `ChangeKind` vocabulary (§2.3): `created`
  (key appears), `modified` (key present in both, content differs after `ignore-paths` removal),
  `descoped` (key disappears from the output — the upstream object may well still exist; the
  collection no longer contains it, which is precisely `descoped`, not `deleted`).
- The baseline rule is unchanged: the first run records the keyed snapshot and emits nothing.
- Reordering of elements and whitespace are inherently ignored (comparison is per-key, not
  positional).

**What this buys (the #81 motivating case):** "three tasks became overdue" lands as three precise
`modified` observations with stable per-task `objectKey`s — instead of one opaque "output changed"
blob — and a re-sorted list produces zero observations.

**`path` syntax (resolved).** `path` is a **minimal dotted path**. Authors may use either explicit
root form (`$.tasks`, `$.data.items`) or bare root-relative form (`tasks`, `data.items`). There are
no wildcards, array indices, filters, or recursive descent — deliberately the smallest grammar that
keeps the §12 examples valid while allowing the common monitor-author shorthand. `path` MUST select
exactly **one array**; a path that resolves to a non-array (or to nothing) is an error (surfaced at
observe time with a precise message naming the path). `ignore-paths` entries use the same dotted
syntax and address fields **within each element** (relative to the element root, e.g. `$.fetchedAt`
or `fetchedAt`). The keyed-collection `collection` block is only valid under `strategy: json-diff`;
under `text-diff`/`exit-code` (or a defaulted/absent strategy) it is rejected by
`agentmonitors validate` with `change-detection.collection requires strategy: json-diff` (BP3 —
authoring-time error).

Validation note: each element's `key` value must be a scalar (string/number/boolean) and unique
within the collection; a missing or non-scalar key, or a duplicate key value, is an error.

## 13. Target: Caller-Held Cursor Protocol

> **Status: target — sketch only.** Adopted from #81 as the principled optimization **if** poll
> cost ever measurably bites; explicitly not v1, and not a prerequisite for §11 or §12.

Rather than caching output or gating on file mtimes, a poll source threads a **caller-held cursor**
through the command: a `{{state}}` placeholder is templated into the argv, and a `next-state` value
is extracted from the output:

```yaml
watch:
  type: command-poll
  command: ['ofocus', 'changes', '--since', '{{state}}', '--json']
  cursor:
    initial: '0'
    next-state: '$.cursor' # extracted from the parsed output after each run
```

This generalizes the stateful baseline the sources already keep (PP6): the cursor lives in the same
per-monitor `nextState` slot, the polled tool stays stateless (it merely answers "what changed since
`<cursor>`?" — `git <cursor>..HEAD`, `kubectl --resource-version`, a task CLI's change generation),
and change detection stays where the data lives **without** hidden cross-invocation state inside the
tool. Sequencing (from #81): ship §11 first, measure, and design this fully only against observed
poll cost.
