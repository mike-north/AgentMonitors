/** A `watchMonitors()` call that fails leaves no watcher running (002 §2.3, issue #894). */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SourceRegistry } from '../observation/registry.js';
import type { ObservationResult } from '../observation/types.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

let workspace: string;
let monitors: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), 'watch-startup-failure-'));
  monitors = path.join(workspace, 'monitors');
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

function define(id: string, type: string): void {
  mkdirSync(path.join(monitors, id), { recursive: true });
  writeFileSync(
    path.join(monitors, id, 'MONITOR.md'),
    `---\nwatch:\n  type: ${type}\n---\nReport changes.\n`,
  );
}

/** An error callback that throws makes startup itself fail at that monitor. */
const rethrow = (_monitorId: string, error: Error): never => {
  throw error;
};

/** A runtime whose watchers run until aborted, and how many run now. */
function open() {
  const running = { count: 0 };
  const registry = new SourceRegistry();
  registry.register({
    name: 'fixture',
    scopeSchema: { type: 'object' },
    observe: () => Promise.resolve({ observations: [] }),
    // eslint-disable-next-line require-yield -- an idle watcher yields nothing
    async *watch(_config, { signal }): AsyncGenerator<ObservationResult> {
      running.count += 1;
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => {
          resolve();
        });
      });
      running.count -= 1;
    },
  });
  const runtime = new AgentMonitorRuntime(
    new RuntimeStore(createDb(':memory:')),
    registry,
    [],
  );
  return { running, runtime };
}

it('stops the watchers it started before a later monitor failed', async () => {
  define('a', 'fixture');
  define('b', 'missing');
  const { running, runtime } = open();

  await expect(
    runtime.watchMonitors(monitors, workspace, { onError: rethrow }),
  ).rejects.toThrow('unknown source "missing"');
  // A watcher left behind would start on a later turn.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(running.count).toBe(0);

  // The failed call released its slot, so a corrected tree can be watched.
  rmSync(path.join(monitors, 'b'), { recursive: true });
  const handle = await runtime.watchMonitors(monitors, workspace);
  expect(handle.monitorIds).toEqual(['a']);
  await vi.waitFor(() => {
    expect(running.count).toBe(1);
  });
  await handle.stop();
  expect(running.count).toBe(0);
});

it('leaves watchers of an earlier successful call running', async () => {
  define('a', 'fixture');
  const { running, runtime } = open();
  const handle = await runtime.watchMonitors(monitors, workspace);
  await vi.waitFor(() => {
    expect(running.count).toBe(1);
  });

  define('b', 'missing');
  await expect(
    runtime.watchMonitors(monitors, workspace, { onError: rethrow }),
  ).rejects.toThrow('unknown source "missing"');
  expect(running.count).toBe(1);
  await handle.stop();
  expect(running.count).toBe(0);
});
