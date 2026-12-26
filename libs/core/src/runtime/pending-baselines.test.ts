/** Which monitors still lack a first baseline (002 §2.10). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { ObservationSource } from '../observation/types.js';
import { SourceRegistry } from '../observation/registry.js';
import { createDb } from '../storage/db.js';
import { AgentMonitorRuntime } from './service.js';
import { RuntimeStore } from './store.js';

let root = '';
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const source = (
  name: string,
  extra: Partial<ObservationSource> = {},
): ObservationSource => ({
  name,
  scopeSchema: { type: 'object' },
  observe: () => Promise.resolve({ observations: [] }),
  ...extra,
});

it('lists only monitors that can and have not yet recorded a baseline', async () => {
  root = mkdtempSync(path.join(tmpdir(), 'pending-baselines-'));
  const monitor = (id: string, type: string, extra = '') => {
    mkdirSync(path.join(root, id));
    writeFileSync(
      path.join(root, id, 'MONITOR.md'),
      `---\nname: ${id}\nwatch:\n  type: ${type}\n${extra}urgency: normal\n---\nReview.\n`,
    );
  };
  monitor('quiet', 'quiet');
  monitor('broken', 'broken');
  monitor('cron', 'quiet', "cadence:\n  cron: '0 0 1 1 *'\n");
  monitor('pushed', 'pushed');
  const registry = new SourceRegistry();
  registry.register(source('quiet'));
  registry.register(
    source('broken', {
      observe: () => Promise.reject(new Error('unreadable')),
    }),
  );
  registry.register(
    source('pushed', {
      watch: async function* () {
        await Promise.resolve();
        yield { observations: [] };
      },
    }),
  );
  const runtime = new AgentMonitorRuntime(
    new RuntimeStore(createDb(path.join(root, 'db.sqlite'))),
    registry,
  );

  const before = await runtime.pendingBaselines(root);
  expect(before.pending.sort()).toEqual(['broken', 'quiet']);
  expect(before.failed).toEqual([]);

  await runtime.tick(root);

  // Added after the tick, which rejects an unregistered source. It is never
  // observed, so it is neither pending nor a failed observation.
  monitor('unknown', 'not-registered');

  // A source with no observations and no state still has its baseline.
  expect(await runtime.pendingBaselines(root)).toEqual({
    pending: [],
    failed: ['broken'],
  });
});
