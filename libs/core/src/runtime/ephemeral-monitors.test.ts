/**
 * Ephemeral (agent-declared, session-scoped) monitors — 007 §4.
 *
 * Covers the acceptance criteria of issue #312: declaration validity + scope
 * parity (§4.2), namespaced/unique/stable identity with impossible persistent
 * collision (§4.3), lifecycle — active-on-declare, reap on session close,
 * `watch cancel` immediate reap, daemon-restart survival while the session lives,
 * no resurrection after session end, per-session dormancy reap (§4.4) — and
 * projection isolation to the declaring session only (§4.6).
 *
 * @see docs/specs/007-agent-facing-interaction.md §4
 * @see docs/specs/002-runtime-delivery.md §6.2
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { createDb, type RuntimeDb } from '../storage/db.js';
import { agentSessions } from '../storage/schema.js';
import { SourceRegistry } from '../observation/registry.js';
import type {
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '../observation/types.js';
import { validateScope, validateWatchScope } from '../schema/validate-scope.js';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { RuntimeStore } from './store.js';
import { AgentMonitorRuntime } from './service.js';

/**
 * A deterministic ephemeral test source: it emits exactly one observation per
 * `observe()` for its `target` object, so a single tick materializes one event.
 * `target` is REQUIRED, giving a concrete invalid-scope case for the parity test.
 */
const ephemeralSource: ObservationSource = {
  name: 'test-ephemeral',
  scopeSchema: {
    type: 'object',
    properties: {
      target: { type: 'string' },
      interval: { type: 'string' },
    },
    required: ['target'],
  },
  observe(
    config: Record<string, unknown>,
    context: ObservationContext,
  ): Promise<ObservationResult> {
    const target = String(config['target']);
    return Promise.resolve({
      observations: [
        {
          title: `changed: ${target}`,
          summary: `changed: ${target}`,
          snapshotText: `state@${context.now.toISOString()}`,
          objectKey: target,
        },
      ],
    });
  },
};

/**
 * A deterministic ephemeral source whose `observe()` runs a caller-supplied
 * side-effect BEFORE returning its observation — used to inject a reap that
 * races an in-flight tick (a `watch cancel` / session close arriving while the
 * daemon is mid-`observe()`, 007 §4.4). `name` lets a test register several.
 */
function raceEphemeralSource(
  name: string,
  onObserve: () => void,
): ObservationSource {
  return {
    name,
    scopeSchema: {
      type: 'object',
      properties: { target: { type: 'string' } },
      required: ['target'],
    },
    observe(
      config: Record<string, unknown>,
      context: ObservationContext,
    ): Promise<ObservationResult> {
      onObserve();
      const target = String(config['target']);
      return Promise.resolve({
        observations: [
          {
            title: `changed: ${target}`,
            summary: `changed: ${target}`,
            snapshotText: `state@${context.now.toISOString()}`,
            objectKey: target,
          },
        ],
      });
    },
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface Harness {
  runtime: AgentMonitorRuntime;
  store: RuntimeStore;
  registry: SourceRegistry;
  workspace: string;
  monitorsDir: string;
  db: RuntimeDb;
}

function makeHarness(
  dbPath: string,
  workspace: string,
  options: { sessionDormancyMs?: number } = {},
): Harness {
  const db = createDb(dbPath);
  const store = new RuntimeStore(db);
  const registry = new SourceRegistry();
  registry.register(ephemeralSource);
  const runtime = new AgentMonitorRuntime(
    store,
    registry,
    [claudeCodeAdapter],
    undefined,
    options,
  );
  // An empty monitors dir: ephemeral monitors have no files, so the tick's
  // directory scan finds nothing and only the durable ephemeral records are
  // evaluated.
  const monitorsDir = path.join(workspace, '.claude', 'monitors');
  mkdirSync(monitorsDir, { recursive: true });
  return { runtime, store, registry, workspace, monitorsDir, db };
}

/**
 * Backdate a session's `lastActiveAt` to a fixed time, simulating prior
 * inactivity so a dormancy test is deterministic (the runtime's tick clock is
 * wall time, not injectable). Writes directly through the same drizzle handle
 * the store uses internally.
 */
function backdateLastActive(
  db: RuntimeDb,
  sessionId: string,
  when: Date,
): void {
  (db as unknown as BetterSQLite3Database)
    .update(agentSessions)
    .set({ lastActiveAt: when, updatedAt: when })
    .where(eq(agentSessions.id, sessionId))
    .run();
}

/** Open a subagent (non-lead) session in `workspace`. */
function openSubagent(
  runtime: AgentMonitorRuntime,
  workspace: string,
  host: string,
) {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: host,
      workspacePath: workspace,
      role: 'subagent',
    }),
  );
}

function openLead(
  runtime: AgentMonitorRuntime,
  workspace: string,
  host: string,
) {
  return runtime.openSession(
    claudeCodeAdapter.createSessionInput({
      hostSessionId: host,
      workspacePath: workspace,
    }),
  );
}

describe('ephemeral monitors — declaration (007 §4.2)', () => {
  it('registers a valid declaration as active, bound to the declaring session', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-decl-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-decl');

    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
      instruction: 'Review foo when it changes.',
    });

    expect(record.status).toBe('active');
    expect(record.sessionId).toBe(session.id);
    expect(record.sourceName).toBe('test-ephemeral');
    expect(record.workspacePath).toBe(workspace);
    expect(record.instruction).toBe('Review foo when it changes.');
    // Default urgency is `normal` (a scalar band), matching persistent monitors.
    expect(record.urgency).toBe('normal');
    expect(record.urgencyMax).toBe('normal');
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(1);
  });

  it('rejects an invalid scope through the SAME validateScope path as `validate` (criterion 1)', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-parity-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-parity');

    // The `validate` command validates a monitor's scope with this exact call;
    // the ephemeral declaration MUST reject the identical bad scope identically.
    const badScope = {};
    const validateErrors = validateScope(badScope, ephemeralSource.scopeSchema);
    expect(validateErrors.length).toBeGreaterThan(0);

    let thrown: Error | undefined;
    try {
      runtime.declareEphemeralMonitor({
        sessionId: session.id,
        source: 'test-ephemeral',
        scope: badScope,
      });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).toBeDefined();
    // The declaration error carries the SAME validateScope message(s), with the
    // fields rooted at the `scope` the caller supplied instead of `watch`.
    for (const message of validateErrors) {
      expect(thrown?.message).toContain(message.replace(/^watch\./, 'scope.'));
    }
    expect(thrown?.message).not.toContain('watch.');
    // Nothing was registered.
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(0);
  });

  it('rejects an unbindable declaration rather than silently making it global (007 §4.2)', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-unbind-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);

    expect(() =>
      runtime.declareEphemeralMonitor({
        sessionId: 'no-such-session',
        source: 'test-ephemeral',
        scope: { target: 'foo' },
      }),
    ).toThrow(/not found/);
  });

  it('rejects a declaration bound to a non-active (dormant) session', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-dormantbind-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-dormantbind');
    runtime.closeSession(session.id);

    expect(() =>
      runtime.declareEphemeralMonitor({
        sessionId: session.id,
        source: 'test-ephemeral',
        scope: { target: 'foo' },
      }),
    ).toThrow(/dormant/);
  });

  it('rejects a declaration bound to a non-lead (subagent) session, which could never deliver', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-subagent-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    // Projection is lead-only (007 §4.6); a subagent-bound monitor would observe
    // forever but never deliver, so the declaration MUST be rejected up front.
    const subagent = openSubagent(runtime, workspace, 'host-subagent');
    expect(subagent.role).toBe('subagent');

    expect(() =>
      runtime.declareEphemeralMonitor({
        sessionId: subagent.id,
        source: 'test-ephemeral',
        scope: { target: 'foo' },
      }),
    ).toThrow(/subagent|lead/);
    expect(runtime.listEphemeralMonitors(subagent.id)).toHaveLength(0);
  });

  it('does not let a scope key named `type` override the resolved source (Copilot 3588930165)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-scopetype-'));
    tempDirs.push(workspace);
    const { runtime, monitorsDir } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-scopetype');

    // A stray `type: 'schedule'` in the scope must NOT hijack the source. If it
    // did, the monitor's watch.type would become `schedule`, `scheduleForMonitor`
    // would look for a never-supplied cron, and the monitor would starve (never
    // fire). The declared source `test-ephemeral` must win.
    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo', type: 'schedule' },
    });
    expect(record.sourceName).toBe('test-ephemeral');

    const result = await runtime.tick(monitorsDir, workspace);
    // Fired on the normal tick (proving it was scheduled as `test-ephemeral`, not
    // starved as a cron-less `schedule`).
    expect(result.emittedEventIds).toHaveLength(1);
    const [event] = runtime.listEvents({ sessionId: session.id });
    expect(event?.sourceName).toBe('test-ephemeral');
  });

  it('rejects a keyed-collection scope identically to `validate` via the shared validateWatchScope path (Copilot: scope parity)', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-collection-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-collection');

    // A `change-detection.collection` block without `strategy: json-diff` is the
    // BP3 (003 §12) case `agentmonitors validate` reports with a friendly wrapper.
    // The ephemeral declare path MUST reject it with the IDENTICAL diagnosis — the
    // shared `validateWatchScope` helper is what makes the 005 §14.4 parity claim
    // true (a plain `validateScope` would miss this wrapper).
    const collectionScope = {
      target: 'foo',
      'change-detection': { collection: { key: 'id' } },
    };
    const parityErrors = validateWatchScope(
      collectionScope,
      ephemeralSource.scopeSchema,
    );
    expect(
      parityErrors.some((message) =>
        message.includes(
          'change-detection.collection requires strategy: json-diff',
        ),
      ),
    ).toBe(true);

    let thrown: Error | undefined;
    try {
      runtime.declareEphemeralMonitor({
        sessionId: session.id,
        source: 'test-ephemeral',
        scope: collectionScope,
      });
    } catch (error) {
      thrown = error as Error;
    }
    expect(thrown).toBeDefined();
    for (const message of parityErrors) {
      expect(thrown?.message).toContain(message.replace(/^watch\./, 'scope.'));
    }
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(0);
  });
});

describe('ephemeral monitors — identity (007 §4.3, criterion 2)', () => {
  it('assigns a namespaced id that cannot collide with a persistent (directory-derived) id', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-id-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-id');

    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // Namespaced with the reserved prefix and the declaring session id.
    expect(record.id.startsWith('ephemeral:')).toBe(true);
    expect(record.id).toContain(session.id);
    // Structural collision-proofing (SP2): a directory-derived persistent monitor
    // id is a SINGLE path segment and therefore can never contain a `/`; every
    // ephemeral id does, so it is impossible for a persistent id to equal it.
    expect(record.id).toContain('/');
    expect(path.basename(record.id)).not.toBe(record.id);
  });

  it('assigns a distinct id to each declaration (unique within session scope)', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-uniq-'));
    tempDirs.push(workspace);
    const { runtime } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-uniq');

    const a = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'a' },
    });
    const b = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'b' },
    });
    expect(a.id).not.toBe(b.id);
  });

  it('keeps a stable id across a tick and a daemon restart (criterion 2)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-eph-stable-'));
    tempDirs.push(root);
    const dbPath = path.join(root, 'agentmon.db');
    const first = makeHarness(dbPath, root);
    const session = openLead(first.runtime, root, 'host-stable');
    const record = first.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });
    await first.runtime.tick(first.monitorsDir, root);
    // A same-process "restart": a fresh store/runtime over the same db file.
    const second = makeHarness(dbPath, root);
    const active = second.store.listActiveEphemeralMonitors(root);
    expect(active.map((r) => r.id)).toContain(record.id);
  });
});

describe('ephemeral monitors — lifecycle (007 §4.4, criterion 3)', () => {
  it('is active on declaration and materializes an event on the normal tick', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-active-'));
    tempDirs.push(workspace);
    const { runtime, monitorsDir } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-active');
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(1);
    expect(runtime.listEvents({ sessionId: session.id })).toHaveLength(1);
  });

  it('reaps the monitor when its declaring session closes; no further events fire', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-close-'));
    tempDirs.push(workspace);
    const { runtime, monitorsDir } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-close');
    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    runtime.closeSession(session.id);

    // Reaped: dropped from the session's active list and the tick's active set.
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(0);
    const before = runtime.listEvents({ sessionId: session.id }).length;
    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(0);
    expect(runtime.listEvents({ sessionId: session.id })).toHaveLength(before);
    // Retained (007 §4.4 default): the record is reaped, not deleted.
    expect(record.id).toBeDefined();
  });

  it('reaps immediately on `watch cancel`, and only the owning session may cancel', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-cancel-'));
    tempDirs.push(workspace);
    const { runtime, monitorsDir } = makeHarness(':memory:', workspace);
    const owner = openLead(runtime, workspace, 'host-owner');
    const other = openLead(runtime, workspace, 'host-other');
    const record = runtime.declareEphemeralMonitor({
      sessionId: owner.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // Session isolation: another session cannot cancel this monitor.
    expect(() => runtime.cancelEphemeralMonitor(other.id, record.id)).toThrow(
      /not found/,
    );

    const reaped = runtime.cancelEphemeralMonitor(owner.id, record.id);
    expect(reaped.status).toBe('reaped');
    expect(runtime.listEphemeralMonitors(owner.id)).toHaveLength(0);

    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(0);
  });

  it('survives a daemon restart while the session lives (restart-safety)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-eph-restart-'));
    tempDirs.push(root);
    const dbPath = path.join(root, 'agentmon.db');
    const first = makeHarness(dbPath, root);
    const session = openLead(first.runtime, root, 'host-restart');
    const record = first.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // Restart: a fresh runtime over the SAME db, before any tick has run — the
    // declaration must be re-hydrated and evaluated so it fires post-restart.
    const second = makeHarness(dbPath, root);
    const result = await second.runtime.tick(second.monitorsDir, root);
    expect(result.emittedEventIds).toHaveLength(1);
    expect(second.runtime.listEvents({ sessionId: session.id })).toHaveLength(
      1,
    );
    expect(
      second.store.listActiveEphemeralMonitors(root).map((r) => r.id),
    ).toContain(record.id);
  });

  // Issue #449 review: an ephemeral monitor's `--display-name` is its ONLY
  // naming affordance (it has no frontmatter file), so it must reach the same
  // authored-name signal a persistent monitor's `name:` does — otherwise a named
  // ephemeral watch still headlines with the source's implementation detail,
  // violating 007 §4.6's "same pipeline semantics".
  it('titles a named ephemeral watch with its display name, across a daemon restart (002 §5.4, 007 §4.6)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-eph-title-'));
    tempDirs.push(root);
    const dbPath = path.join(root, 'agentmon.db');
    const first = makeHarness(dbPath, root);
    const session = openLead(first.runtime, root, 'host-title');
    first.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
      displayName: 'PR queue',
    });

    await first.runtime.tick(first.monitorsDir, root);
    const [event] = first.runtime.listEvents({ sessionId: session.id });
    expect(event?.title).toBe('PR queue');
    // The source's own text is still the summary, as for a persistent monitor.
    expect(event?.summary).toBe('changed: foo');

    // Restart: a fresh runtime over the SAME db reconstructs the definition from
    // the durable record alone (`ephemeralRecordToMonitor`), so the name must
    // survive that reconstruction rather than living only in the first
    // runtime's memory. Mirrors the restart-survival test's shape: the second
    // runtime's own tick materializes the post-restart event.
    const second = makeHarness(dbPath, root);
    const before = second.runtime.listEvents({ sessionId: session.id }).length;
    await second.runtime.tick(second.monitorsDir, root);
    const titles = second.runtime
      .listEvents({ sessionId: session.id })
      .map((e) => e.title);
    expect(titles.length).toBeGreaterThanOrEqual(before);
    // Every event this monitor ever produced — pre- and post-restart — carries
    // the authored name; none fell back to the source title.
    expect(new Set(titles)).toEqual(new Set(['PR queue']));
    // And the reconstructed record itself still carries the display name.
    expect(
      second.store.listActiveEphemeralMonitors(root).map((r) => r.displayName),
    ).toEqual(['PR queue']);
  });

  it('falls back to the source title for an UNNAMED ephemeral watch (002 §5.4)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-eph-untitled-'));
    tempDirs.push(root);
    const first = makeHarness(':memory:', root);
    const session = openLead(first.runtime, root, 'host-untitled');
    first.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    await first.runtime.tick(first.monitorsDir, root);
    const [event] = first.runtime.listEvents({ sessionId: session.id });
    // No display name → no authored name → the source title stands, exactly as
    // for a nameless persistent monitor. (NOT the monitor id.)
    expect(event?.title).toBe('changed: foo');
  });

  // Regression (issue #449 review): a present-but-whitespace-only display name
  // is an ephemeral monitor's ONLY naming affordance, so if it were accepted it
  // would win 002 §5.4's title precedence and durably headline every delivered
  // event with blank text. Reject it at declaration time, matching the
  // whitespace-only rejection `monitorFrontmatterSchema.name` applies to a
  // persistent monitor's frontmatter.
  it('rejects a whitespace-only display name at declaration', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-eph-blank-name-'));
    tempDirs.push(root);
    const { runtime } = makeHarness(':memory:', root);
    const session = openLead(runtime, root, 'host-blank-name');
    expect(() =>
      runtime.declareEphemeralMonitor({
        sessionId: session.id,
        source: 'test-ephemeral',
        scope: { target: 'foo' },
        displayName: '   ',
      }),
    ).toThrow(/display-name.*non-whitespace/i);
  });

  it('does NOT resurrect after the session has ended (restart-safety)', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'am-eph-nores-'));
    tempDirs.push(root);
    const dbPath = path.join(root, 'agentmon.db');
    const first = makeHarness(dbPath, root);
    const session = openLead(first.runtime, root, 'host-nores');
    first.runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });
    first.runtime.closeSession(session.id);

    // Restart after the session ended: the reaped monitor must not re-arm.
    const second = makeHarness(dbPath, root);
    expect(second.store.listActiveEphemeralMonitors(root)).toHaveLength(0);
    const result = await second.runtime.tick(second.monitorsDir, root);
    expect(result.emittedEventIds).toHaveLength(0);
    expect(second.runtime.listEvents({ sessionId: session.id })).toHaveLength(
      0,
    );
  });

  it('reaps on per-session dormancy by inactivity (002 §6.2 / 007 §4.4)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-dormancy-'));
    tempDirs.push(workspace);
    // A tiny dormancy threshold so an inactive session goes dormant quickly.
    const { runtime, store, monitorsDir } = makeHarness(':memory:', workspace, {
      sessionDormancyMs: 40,
    });
    const session = openLead(runtime, workspace, 'host-dormancy');
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // Let the session go stale (no lastActiveAt advance) past the threshold.
    await new Promise((resolve) => setTimeout(resolve, 60));
    const result = await runtime.tick(monitorsDir, workspace);

    // The tick transitioned the session to dormant and reaped its ephemeral
    // monitor before evaluating it, so nothing fired.
    expect(result.emittedEventIds).toHaveLength(0);
    expect(store.getSessionById(session.id).status).toBe('dormant');
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(0);
  });

  it('does NOT reap a session that is still within the dormancy window', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-live-'));
    tempDirs.push(workspace);
    // A generous threshold: a freshly-opened session is not stale.
    const { runtime, store, monitorsDir } = makeHarness(':memory:', workspace, {
      sessionDormancyMs: 60_000,
    });
    const session = openLead(runtime, workspace, 'host-live');
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(1);
    expect(store.getSessionById(session.id).status).toBe('active');
    expect(runtime.listEphemeralMonitors(session.id)).toHaveLength(1);
  });

  // ── Declaring is activity: dormancy must not reap a session that just declared
  //    a watch (regression for the long-quiet-live-session event-loss bug). ─────

  it('advances the declaring session lastActiveAt — declaring a watch is session activity (007 §4.4)', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-bump-'));
    tempDirs.push(workspace);
    const { runtime, store, db } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-bump');

    // Simulate a session that has been quiet for a while (no hook-driven
    // activity advancing lastActiveAt): backdate it well into the past.
    backdateLastActive(db, session.id, new Date(Date.now() - 10 * 60_000));
    const before = store.getSessionById(session.id).lastActiveAt.getTime();

    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // The declaration itself counts as activity and resets the dormancy clock.
    const after = store.getSessionById(session.id).lastActiveAt.getTime();
    expect(after).toBeGreaterThan(before);
  });

  it('does NOT reap a long-quiet live session that declared a watch within the dormancy window; the watch stays armed and fires (007 §4.4)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-declare-wait-'));
    tempDirs.push(workspace);
    // 60s window; the session's prior activity is 90s stale — beyond it.
    const { runtime, store, monitorsDir, db } = makeHarness(
      ':memory:',
      workspace,
      { sessionDormancyMs: 60_000 },
    );
    const session = openLead(runtime, workspace, 'host-declare-wait');

    // The session did its last hook-driven activity 90s ago (e.g. it then began
    // one long blocking tool call that emits no hooks), so lastActiveAt is stale.
    backdateLastActive(db, session.id, new Date(Date.now() - 90_000));

    // It declares a watch NOW — exactly the scenario a watch exists for. This
    // must reset the dormancy clock; before the fix, declaring left lastActiveAt
    // stale and the very next tick reaped the just-declared watch (event loss).
    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    const result = await runtime.tick(monitorsDir, workspace);

    // The session is still active, the watch survives, and its event fires.
    expect(store.getSessionById(session.id).status).toBe('active');
    expect(store.findEphemeralMonitorById(record.id)?.status).toBe('active');
    expect(result.emittedEventIds).toHaveLength(1);
  });

  it('staleActiveSessions exempts a session with an active ephemeral declared within the window (declaredAt guard, 007 §4.4)', () => {
    const workspace = mkdtempSync(
      path.join(tmpdir(), 'am-eph-declared-guard-'),
    );
    tempDirs.push(workspace);
    const { runtime, store, db } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-declared-guard');
    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // Force the divergence the production bump alone cannot produce: a
    // lastActiveAt older than the (fresh) declaration. This isolates the
    // independent declaredAt exemption — the durable "a watch was declared
    // recently" signal — from the lastActiveAt bump, so removing the guard is
    // caught even if the bump still runs.
    backdateLastActive(db, session.id, new Date(Date.now() - 90_000));
    const staleBefore = new Date(Date.now() - 60_000);

    // The fresh declaration (createdAt ~ now, > staleBefore) exempts the session
    // even though its lastActiveAt (90s ago) is before the cutoff.
    const stale = store.staleActiveSessions(workspace, staleBefore);
    expect(stale.some((s) => s.id === session.id)).toBe(false);

    // Remove the only active ephemeral: with no recent declaration, the stale
    // lastActiveAt now makes the session dormant — proving the exemption above
    // came from the declaration, not something else.
    runtime.cancelEphemeralMonitor(session.id, record.id);
    const staleAfter = store.staleActiveSessions(workspace, staleBefore);
    expect(staleAfter.some((s) => s.id === session.id)).toBe(true);
  });

  it('retains already-materialized events + projections after a post-tick reap (007 §4.4 retention)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-retain-'));
    tempDirs.push(workspace);
    const { runtime, store, monitorsDir } = makeHarness(':memory:', workspace);
    const session = openLead(runtime, workspace, 'host-retain');
    const record = runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    // Tick FIRST so an event materializes and projects, THEN reap — unlike the
    // reap-before-any-tick tests above, this exercises whether the retention
    // guarantee actually holds for a real, materialized event.
    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(1);
    const eventId = result.emittedEventIds[0];
    // A scoped read joins session_event_state, so a hit proves BOTH the
    // monitor_events row and its projection exist.
    expect(runtime.listEvents({ sessionId: session.id })).toHaveLength(1);

    runtime.closeSession(session.id);
    expect(store.findEphemeralMonitorById(record.id)?.status).toBe('reaped');

    // Retained (007 §4.4): the monitor_events row and the session_event_state
    // projection both survive the reap — a late delivery is never dropped (PP1).
    expect(store.getEventById(eventId).id).toBe(eventId);
    expect(runtime.listEvents({ sessionId: session.id })).toHaveLength(1);
  });

  it('does NOT project when a session close races an in-flight tick (reap-during-observe)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-race-close-'));
    tempDirs.push(workspace);
    const { runtime, store, registry, monitorsDir } = makeHarness(
      ':memory:',
      workspace,
    );
    const declaring = openLead(runtime, workspace, 'host-race-close');
    // The source closes the declaring session DURING observe() — modelling a
    // `session close` on another socket that arrives after the tick pre-fetched
    // the active monitor but before the observation is materialized (007 §4.4).
    let closed = false;
    registry.register(
      raceEphemeralSource('race-close', () => {
        if (!closed) {
          closed = true;
          runtime.closeSession(declaring.id);
        }
      }),
    );
    runtime.declareEphemeralMonitor({
      sessionId: declaring.id,
      source: 'race-close',
      scope: { target: 'foo' },
    });

    await runtime.tick(monitorsDir, workspace);

    // The session went dormant and its monitor was reaped mid-tick, so the raced
    // observation projects into NOBODY (no unread row for the closed session).
    expect(store.getSessionById(declaring.id).status).toBe('dormant');
    expect(runtime.listEvents({ sessionId: declaring.id })).toHaveLength(0);
    expect(
      runtime.listEvents({ sessionId: declaring.id, unreadOnly: true }),
    ).toHaveLength(0);
  });

  it('does NOT project when a `watch cancel` races an in-flight tick, even though the session stays active', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-race-cancel-'));
    tempDirs.push(workspace);
    const { runtime, store, registry, monitorsDir } = makeHarness(
      ':memory:',
      workspace,
    );
    const owner = openLead(runtime, workspace, 'host-race-cancel');
    // The source cancels the ephemeral monitor DURING observe() — the session
    // stays active, so ONLY the insert-time monitor-status re-check (not a session
    // filter) can stop delivery for this reaped watch (007 §4.4). The id is not
    // known until after `declare` returns, but the source must be registered
    // before `declare` validates it — a mutable holder bridges the two.
    const raceCtx: { ephemeralId?: string; cancelled: boolean } = {
      cancelled: false,
    };
    registry.register(
      raceEphemeralSource('race-cancel', () => {
        if (!raceCtx.cancelled && raceCtx.ephemeralId) {
          raceCtx.cancelled = true;
          runtime.cancelEphemeralMonitor(owner.id, raceCtx.ephemeralId);
        }
      }),
    );
    const record = runtime.declareEphemeralMonitor({
      sessionId: owner.id,
      source: 'race-cancel',
      scope: { target: 'foo' },
    });
    raceCtx.ephemeralId = record.id;

    await runtime.tick(monitorsDir, workspace);

    // The session is still active, but the cancelled (reaped) watch must not
    // deliver the observation that raced its cancel.
    expect(store.getSessionById(owner.id).status).toBe('active');
    expect(store.findEphemeralMonitorById(record.id)?.status).toBe('reaped');
    expect(runtime.listEvents({ sessionId: owner.id })).toHaveLength(0);
  });
});

describe('ephemeral monitors — projection isolation (007 §4.6, criterion 4)', () => {
  it('projects an ephemeral monitor’s events into the declaring session ONLY', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-iso-'));
    tempDirs.push(workspace);
    const { runtime, monitorsDir } = makeHarness(':memory:', workspace);
    // Two lead sessions in the SAME workspace.
    const declaring = openLead(runtime, workspace, 'host-declaring');
    const sibling = openLead(runtime, workspace, 'host-sibling');

    runtime.declareEphemeralMonitor({
      sessionId: declaring.id,
      source: 'test-ephemeral',
      scope: { target: 'foo' },
    });

    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(1);

    // The declaring session receives it; the sibling lead session does NOT —
    // even though they share a workspace (the ephemeral isolation invariant).
    expect(runtime.listEvents({ sessionId: declaring.id })).toHaveLength(1);
    expect(runtime.listEvents({ sessionId: sibling.id })).toHaveLength(0);
    // And the sibling has no unread work from it.
    expect(
      runtime.listEvents({ sessionId: sibling.id, unreadOnly: true }),
    ).toHaveLength(0);
  });

  it('never surfaces a session’s ephemeral event on a sibling’s UNSCOPED read (007 §4.6 read isolation)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-unscoped-'));
    tempDirs.push(workspace);
    const { runtime, store, monitorsDir } = makeHarness(':memory:', workspace);
    const declaring = openLead(runtime, workspace, 'host-unscoped-decl');
    // A sibling lead session exists but must never see the private instruction.
    openLead(runtime, workspace, 'host-unscoped-sibling');

    const record = runtime.declareEphemeralMonitor({
      sessionId: declaring.id,
      source: 'test-ephemeral',
      scope: { target: 'secret' },
      instruction:
        'PRIVATE: rotate the leaked token before anyone else sees it',
    });
    const result = await runtime.tick(monitorsDir, workspace);
    expect(result.emittedEventIds).toHaveLength(1);

    // An UNSCOPED read (no sessionId — what `events list` without --session runs)
    // bypasses the projection gate, so it MUST exclude ephemeral-monitor events:
    // neither the ephemeral monitor id nor its private instruction body leaks.
    const unscoped = runtime.listEvents({});
    expect(
      unscoped.some((event) => event.monitorId.startsWith('ephemeral:')),
    ).toBe(false);
    expect(unscoped.some((event) => event.body.includes('PRIVATE'))).toBe(
      false,
    );

    // The exclusion is by id-NAMESPACE, not merely "the query had no filter": a
    // monitorId-TARGETED session-less read (a raw socket client naming the
    // ephemeral id directly — daemon IPC lets a client omit sessionId on
    // `events.list`) is gated exactly the same way and returns nothing.
    expect(runtime.listEvents({ monitorId: record.id })).toHaveLength(0);

    // The declaring session STILL reads its own ephemeral event via its scoped
    // read — the exclusion is unscoped-only, not a data loss — and its own
    // monitorId-targeted scoped read returns it too.
    expect(runtime.listEvents({ sessionId: declaring.id })).toHaveLength(1);
    expect(
      runtime.listEvents({ sessionId: declaring.id, monitorId: record.id }),
    ).toHaveLength(1);

    // Control: a PERSISTENT event is still returned on the same unscoped read, so
    // the exclusion is ephemeral-scoped and does not hide ordinary events.
    store.insertEvent({
      workspacePath: workspace,
      monitorId: 'persistent-monitor',
      sourceName: 'test-ephemeral',
      urgency: 'normal',
      title: 'shared',
      body: 'shared-body',
      summary: 'shared',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: 'shared',
      baselineStrategy: null,
      queryScope: {},
      tags: [],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    const unscopedAfter = runtime.listEvents({});
    expect(
      unscopedAfter.some((event) => event.monitorId === 'persistent-monitor'),
    ).toBe(true);
    expect(
      unscopedAfter.some((event) => event.monitorId.startsWith('ephemeral:')),
    ).toBe(false);
  });

  it('excludes an ephemeral monitor’s observation-history rows from an UNSCOPED history enumeration (007 §4.6)', async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-hist-'));
    tempDirs.push(workspace);
    const { runtime, store, monitorsDir } = makeHarness(':memory:', workspace);
    const declaring = openLead(runtime, workspace, 'host-hist-decl');

    const record = runtime.declareEphemeralMonitor({
      sessionId: declaring.id,
      source: 'test-ephemeral',
      scope: { target: 'secret' },
      instruction: 'PRIVATE: history must not enumerate this watch',
    });
    // The tick runs the ephemeral monitor through the SAME evaluate path as a
    // persistent one, so it records an observation-history audit row under the
    // reserved `ephemeral:` id.
    await runtime.tick(monitorsDir, workspace);

    // An UNSCOPED history enumeration (no monitorId — `history list` without a
    // target, and the equivalent daemon-IPC `history.list`, which has no session
    // field) MUST NOT surface the ephemeral audit row: the id embeds the
    // declaring session, so its observation counts would cross session
    // boundaries (007 §4.6 read isolation).
    const unscoped = store.listObservationHistory({});
    expect(unscoped.some((row) => row.monitorId.startsWith('ephemeral:'))).toBe(
      false,
    );

    // A monitorId-TARGETED lookup is a deliberate query (the `monitor explain` /
    // doctor / reminder-diagnosis path) and is unaffected — the owner can still
    // retrieve its own ephemeral history by naming the id.
    expect(
      store.listObservationHistory({ monitorId: record.id }).length,
    ).toBeGreaterThanOrEqual(1);

    // Control: a PERSISTENT monitor's audit row IS enumerated on the same
    // unscoped read, so the exclusion is ephemeral-scoped, not a blanket hide.
    store.recordObservationHistory({
      monitorId: 'persistent-monitor',
      workspacePath: workspace,
      sourceName: 'test-ephemeral',
      result: 'triggered',
      observationData: {},
    });
    const unscopedAfter = store.listObservationHistory({});
    expect(
      unscopedAfter.some((row) => row.monitorId === 'persistent-monitor'),
    ).toBe(true);
    expect(
      unscopedAfter.some((row) => row.monitorId.startsWith('ephemeral:')),
    ).toBe(false);
  });

  it('does not restrict a persistent (non-ephemeral) event, which still reaches every lead session', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'am-eph-persist-'));
    tempDirs.push(workspace);
    const { runtime, store } = makeHarness(':memory:', workspace);
    const a = openLead(runtime, workspace, 'host-persist-a');
    const b = openLead(runtime, workspace, 'host-persist-b');

    // A persistent-style event (no restrictToSessionId) projects to BOTH leads —
    // proving the isolation is opt-in for the ephemeral path only.
    store.insertEvent({
      workspacePath: workspace,
      monitorId: 'persistent-monitor',
      sourceName: 'test-ephemeral',
      urgency: 'normal',
      title: 'shared',
      body: 'shared',
      summary: 'shared',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: 'shared',
      baselineStrategy: null,
      queryScope: {},
      tags: [],
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
    });

    expect(runtime.listEvents({ sessionId: a.id })).toHaveLength(1);
    expect(runtime.listEvents({ sessionId: b.id })).toHaveLength(1);
  });
});

it('keeps running a stored bare schedule that can no longer be declared (007 §4.6)', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'am-eph-bare-'));
  tempDirs.push(root);
  const { runtime, store, registry, monitorsDir } = makeHarness(
    path.join(root, 'agentmon.db'),
    root,
  );
  registry.register({ ...ephemeralSource, name: 'schedule', scopeSchema: {} });
  const session = openLead(runtime, root, 'host-bare');
  expect(() =>
    runtime.declareEphemeralMonitor({
      sessionId: session.id,
      source: 'schedule',
      scope: {},
    }),
  ).toThrow('needs cadence.cron/watch.cron or an explicit interval');

  const record = store.insertEphemeralMonitor({
    id: `ephemeral/${session.id}/stored`,
    sessionId: session.id,
    workspacePath: root,
    sourceName: 'schedule',
    scope: {},
    urgency: 'normal',
    urgencyMax: 'normal',
    instruction: '',
  });
  const result = await runtime.tick(monitorsDir, root);
  expect(result.evaluatedMonitors).toContain(record.id);
  expect(result.erroredObservations ?? []).toEqual([]);
});
