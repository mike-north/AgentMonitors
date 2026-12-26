/** Source-plugin contracts separate acquisition and restart state from runtime delivery. */
import type { Urgency } from '../schema/types.js';

/** JSON Schema describing source configuration accepted at the plugin boundary. */
export type JsonSchema = Record<string, unknown>;

/**
 * The lifecycle transition an observed object underwent — a source-agnostic
 * vocabulary every source can speak, so consumers reason about change uniformly:
 *
 * - `created` — a new object or member entered the monitor's scope. This covers
 *   both first-time discovery of an object and a new item appearing in a watched
 *   collection or feed. The object did not previously exist within the monitored
 *   set, regardless of whether it existed somewhere upstream.
 * - `modified` — the object changed while remaining in scope; it existed before
 *   and still exists, but its observed state differs.
 * - `deleted` — the object was **destroyed upstream**; its information is
 *   permanently lost (a file removed from disk, a pull request deleted from the
 *   host). The agent should react as if the data is gone.
 * - `descoped` — the object **still exists upstream** but has left the monitor's
 *   scope, so it is no longer observed; no information is lost. Examples: a file
 *   that no longer matches the monitored globs; a pull request that closed while
 *   the monitor watched only open PRs.
 *
 * `deleted` and `descoped` are deliberately distinct: a `deleted` object is gone;
 * a `descoped` object merely left the observed window. An agent reacts differently
 * to lost information than to an object that moved out of the watched set.
 */
export type ChangeKind = 'created' | 'modified' | 'deleted' | 'descoped';

/**
 * Data returned by an observation source when it detects a change or event.
 *
 * **Sources return current-state snapshots, not diffs (003 §2.5).** An
 * `Observation` describes *what the watched thing is now* — its `snapshotText`
 * and/or `snapshot` metadata capture the current state — never a pre-computed
 * "what changed for the consumer" delta. The runtime is the **sole producer of
 * the delivery diff**: it diffs each observation's `snapshotText` against the
 * consumer's stored baseline (002 §5.2). A source MUST NOT attempt to compute
 * "what is new for recipient X" — it does not hold any recipient's baseline, so
 * that is structurally the runtime's job. This split is what lets one shared
 * observation fan out to recipients with divergent baselines.
 *
 * A source still carries change-detection state via {@link ObservationResult.nextState}
 * (003 §2.4) — but only to decide *whether to emit at all* and to advance its
 * own cursor, never to produce the consumer-facing delta.
 *
 * A single `Observation` MAY be a **composite** assembled from many underlying
 * source calls reduced into one stable, deterministic snapshot under one
 * `objectKey` (003 §2.6) — the runtime sees and diffs it exactly as a
 * single-call snapshot.
 *
 * @see docs/specs/003-source-plugins.md §2.5
 * @see docs/specs/003-source-plugins.md §2.6
 * @see docs/specs/002-runtime-delivery.md §5.2
 */
export interface Observation {
  /**
   * The source's own headline for this observation.
   *
   * This is **not** necessarily the delivered event title. The runtime chooses
   * that at materialization: the monitor's authored `name` when it has one,
   * otherwise this string unchanged (002 §5.4). A source therefore writes a
   * title that reads well as the FALLBACK headline for a nameless monitor.
   *
   * A source interpolating a configuration-identity `objectKey` here (a joined
   * argv, a URL) bounds it with `displayObjectKey` (003 §2.8).
   */
  title: string;
  /** Optional body/description */
  body?: string;
  /**
   * Optional short per-object text for lightweight delivery surfaces.
   *
   * This is what both injecting transports render as the DETAIL LINE beneath the
   * title (006 §4.2.1), so for a monitor with an authored `name` it — not
   * {@link Observation.title} — is the string that names which object moved. A
   * source that supplies a `summary` distinct from its `title` is choosing that
   * text as the surfaced one; the title then appears only for a nameless
   * monitor (the compatibility table in 002 §5.4). When omitted, the runtime
   * derives it from `body`, else `title` (002 §5.1).
   */
  summary?: string;
  /** Raw source payload, preserved for later querying */
  payload?: unknown;
  /** Optional textual snapshot for diffing and timeline views */
  snapshotText?: string;
  /** Source-defined stable object identity, e.g. a PR number or document id */
  objectKey?: string;
  /** Source-defined query metadata used for read-time scoping */
  queryScope?: Record<string, string | string[]>;
  /**
   * The lifecycle transition this observation reports, if the source tracks one.
   * The runtime copies it into the materialized event's `queryScope.changeKind`,
   * so it is filterable without each source populating `queryScope` itself.
   */
  changeKind?: ChangeKind;
  /**
   * Optional source-classified **salience** for this observation — the source's
   * domain judgment of how interrupt-worthy *this specific* observation is
   * (PP3: a domain observation, not runtime reasoning). It is deliberately named
   * `salience`, not `urgency`: `urgency` stays the monitor-level policy knob
   * authored in `MONITOR.md`.
   *
   * The runtime resolves the *effective* urgency as
   * `clamp(salience ?? band.lo, band.lo, band.hi)`, where `band` is the
   * monitor's authored `urgency` range. So salience can escalate the effective
   * urgency only **within** the author's band; a salience outside the band is
   * clamped to the nearest bound. A monitor with a bare scalar `urgency` (the
   * degenerate band `x..x`) can never be escalated, preserving PP5 and full
   * backward compatibility.
   *
   * @see docs/specs/003-source-plugins.md §2.3
   * @see docs/specs/002-runtime-delivery.md §4.1
   */
  salience?: Urgency;
  /**
   * Set when this observation reports the source's own health instead of the
   * watched content: it started `failing`, or it `recovered`. The runtime
   * delivers it as it stands, without the monitor's `shape` or `payload`
   * transform, which are written for the content.
   *
   * @see docs/specs/002-runtime-delivery.md §1.1.6
   * @see docs/specs/003-source-plugins.md §11.5
   */
  health?: 'failing' | 'recovered';
  /** Point-in-time snapshot metadata captured at fire time */
  snapshot?: unknown;
}

/** Runtime-owned context shared by one-shot observations and continuous batch producers. */
export interface ObservationContext {
  /** Persisted state from the previous observation cycle */
  previousState?: unknown;
  /** Timestamp supplied by the runtime */
  now: Date;
  /**
   * Workspace/config root supplied by the runtime when a monitor is evaluated in
   * a project context. File-system-oriented sources use this to resolve
   * project-relative scope without depending on the daemon process cwd.
   */
  workspacePath?: string;
  /**
   * Abort signal for continuous `watch()` execution. The runtime aborts it to
   * tear a watcher down (daemon shutdown, monitor removal). A `watch()`
   * implementation **SHOULD** stop yielding and release resources when it fires.
   * Unused by one-shot `observe()`.
   */
  signal?: AbortSignal;
}

/**
 * One finite source admission unit, returned by observe() or yielded by watch().
 * Observations and their associated restart state commit together before the
 * runtime interprets any member or requests a subsequent watch batch.
 */
export interface ObservationResult {
  /** All source observations covered by this batch's checkpoint; empty is valid. */
  observations: Observation[];
  /**
   * Restart baseline associated with this batch, committed only when every
   * observation is durably admitted as an event, retained retry, held notify
   * work, or policy suppression. Omitted/undefined preserves the prior baseline;
   * null resets to the existing empty object representation. The checkpoint
   * must not skip work outside this finite batch.
   *
   * This is the source's **own change-detection state** (file fingerprints, the
   * last API body, a last-seen commit SHA) — used only to decide *whether* to
   * emit and to advance the source's own cursor. It is **not** a per-recipient
   * baseline and is never the delivery diff: the runtime owns the consumer
   * baseline and is the sole diff producer (003 §2.5, 002 §5.2).
   */
  nextState?: unknown;
  /**
   * Optional diagnostic: a source sets this to signal that a zero-observation
   * cycle has a distinct meaning, as opposed to a genuine "nothing changed".
   * The runtime records it as the matching observation-history outcome instead
   * of `no-change`. Omitted by sources that don't distinguish a special case.
   */
  outcome?: 'rebaselined' | 'no-files-matched';
  /**
   * Optional non-fatal diagnostics a source attaches to an otherwise-successful
   * observation cycle. A warning does **not** mark the cycle as errored — the
   * `nextState` and `observations` are still valid — but it surfaces a likely
   * misconfiguration the author should fix. Example: `api-poll` configured with
   * `change-detection.strategy: json-diff` against a body that does not parse as
   * JSON, which silently degrades to text comparison (003 §4.2).
   *
   * `agentmonitors monitor test` prints these so authors see the problem during
   * a dry-run instead of getting quietly wrong diffing in production.
   */
  warnings?: string[];
  /**
   * Set when the run behind this result produced nothing usable although the source still
   * returns a result (a health observation, a new state). The runtime admits
   * the result as usual and records the run as `errored` with this message, so
   * it MUST NOT contain `env` values or command output (003 §2.9).
   */
  failure?: string;
  /**
   * Optional report of the one-shot execution behind this result, for sources
   * that run something (`command-poll`). `agentmonitors monitor test` shows it.
   * The runtime never persists it (003 §2.9).
   */
  execution?: ObservationExecution;
}

/** What a source's one-shot execution produced, with bounded output excerpts. */
export interface ObservationExecution {
  /** The source's verdict: this run is a failure, not data. */
  failed: boolean;
  /** Exit status, when the program ran to completion. */
  exitCode?: number;
  /** Why no exit status exists (not spawned, timed out, signalled). */
  error?: string;
  stdoutExcerpt: string;
  stderrExcerpt: string;
}

/** A problem with a source's latest observation, as `doctor` reports it. */
export interface SourceHealthProblem {
  /**
   * `failure` fails `doctor`; `warning` withholds the pass without failing it.
   * Later releases may add values: treat an unrecognized one as `warning`.
   */
  severity: 'failure' | 'warning';
  message: string;
}

/**
 * Contract that all observation source plugins must implement.
 *
 * Each plugin is a default export implementing this interface.
 */
export interface ObservationSource {
  /** Unique plugin name (kebab-case, matches `source` field in MONITOR.md) */
  readonly name: string;
  /** JSON Schema fragment describing this source's `scope` configuration */
  readonly scopeSchema: JsonSchema;
  /** Finite, positive observation interval, rounded up to whole milliseconds when used. */
  readonly defaultPollMs?: number;
  /** Whether this source requires a baseline before detecting changes (default: false) */
  readonly stateful?: boolean;
  /** One-shot observation: check for changes and return any observations */
  observe(
    config: Record<string, unknown>,
    context: ObservationContext,
  ): Promise<ObservationResult>;
  /**
   * Select runtime-paced iterator pulls or a source-managed push subscription
   * (002 §2.3). The default is push for existing watch sources.
   */
  readonly watchMode?: 'pull' | 'push';
  /**
   * Explain what is wrong with the latest observation, judged from the source's
   * own persisted {@link ObservationResult.nextState} (003 §2.9). `undefined`
   * means healthy, or that the state says nothing.
   */
  describeHealth?(
    config: Record<string, unknown>,
    state: unknown,
  ): SourceHealthProblem | undefined;
  /**
   * Continuous finite batches of observations and their associated restart state.
   * Use the same result shape as observe(); an empty observations array can
   * checkpoint without new source observations. There is no independent context
   * checkpoint callback. Legacy bare-observation yields are unsupported.
   *
   * With watchMode: 'pull', the runtime owns cadence (002 §2.3). Acquire at
   * most one batch per pull and read the target in response to that pull.
   * The factory and first pull share one acquisition. A legacy push source
   * manages its own subscription and yields batches as they arrive.
   *
   * The runtime admits each complete batch before Interpret or the next iterator
   * pull. Failed admission stops the iterator with the old baseline unchanged.
   * Source acquisition must remain replayable from that baseline; committing a
   * batch is not delivery or agent acknowledgement. Stop and release resources
   * when context.signal aborts. observe() remains the one-shot/restart fallback.
   */
  watch?(
    config: Record<string, unknown>,
    context: ObservationContext,
  ): AsyncIterable<ObservationResult>;
}
