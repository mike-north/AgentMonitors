/** An unwritable hook-state file is not fatal after a commit (002 §8). */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claudeCodeAdapter } from '../adapter/claude.js';
import { SourceRegistry } from '../observation/registry.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

const workspaces: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const workspace of workspaces.splice(0)) {
    rmSync(workspace, { recursive: true, force: true });
  }
});

/** A `broken` session whose hook-state path lies below a file, and a `healthy` one. */
function setup() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'hook-state-failure-'));
  workspaces.push(workspace);
  const blocker = path.join(workspace, 'blocker');
  const warnings = vi
    .spyOn(process, 'emitWarning')
    .mockImplementation(() => undefined);
  const store = new RuntimeStore(createDb(path.join(workspace, 'runtime.db')));
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
    claudeCodeAdapter,
  ]);
  const open = (hostSessionId: string, hookStatePath: string) =>
    runtime.openSession({
      ...claudeCodeAdapter.createSessionInput({
        hostSessionId,
        workspacePath: workspace,
      }),
      hookStatePath,
    });
  const hookStatePath = path.join(blocker, 'hook.json');
  const broken = open('broken', hookStatePath).id;
  // The directory becomes unwritable only after the session is open.
  rmSync(blocker, { recursive: true });
  writeFileSync(blocker, '');
  const healthyPath = path.join(workspace, 'healthy.json');
  open('healthy', healthyPath);
  const addEvent = () =>
    store.insertEvent({
      workspacePath: workspace,
      monitorId: 'm',
      sourceName: 'file-fingerprint',
      urgency: 'normal',
      title: 't',
      body: '',
      summary: 's',
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: 'o',
      queryScope: {},
      tags: [],
      createdAt: new Date(),
    }).id;
  const tick = () => runtime.tick(path.join(workspace, 'monitors'), workspace);
  return {
    runtime,
    broken,
    hookStatePath,
    healthyPath,
    addEvent,
    tick,
    warnings,
  };
}

describe('a hook-state file that cannot be written', () => {
  it('does not fail the session open that committed', () => {
    const { runtime, broken, hookStatePath } = setup();
    // Reopening refreshes the same unwritable path.
    expect(
      runtime.openSession({
        ...claudeCodeAdapter.createSessionInput({ hostSessionId: 'broken' }),
        hookStatePath,
      }).id,
    ).toBe(broken);
  });

  it('returns every claim it commits and accepts acknowledgement', () => {
    const { runtime, broken, addEvent } = setup();
    const eventId = addEvent();

    const claim = runtime.claimDelivery(broken, 'turn-interruptible');

    expect(claim).not.toBeNull();
    expect(runtime.claimDelivery(broken, 'turn-interruptible')).toBeNull();
    expect(runtime.acknowledgeSession(broken, [eventId])).toBe(1);
    expect(runtime.closeSession(broken).status).toBe('dormant');
  });

  it('does not stop a tick from refreshing other sessions', async () => {
    const { healthyPath, addEvent, tick, warnings, broken } = setup();
    rmSync(healthyPath);
    addEvent();

    await tick();
    await tick();

    expect(existsSync(healthyPath)).toBe(true);
    // Reported once, not on every tick.
    expect(warnings.mock.calls).toEqual([
      [
        expect.stringContaining(`session ${broken}`),
        'AgentMonitorsHookStateWarning',
      ],
    ]);
  });
});
