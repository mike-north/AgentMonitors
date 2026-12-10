import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  createDb,
} from '@agentmonitors/core';
import { describe, expect, it, vi } from 'vitest';
import { registerCoreSources } from './sources.js';

describe.each([
  { name: 'file-fingerprint', scope: '  globs: ["*.txt"]\n', seconds: 30 },
  { name: 'api-poll', scope: '  url: https://example.com\n', seconds: 300 },
  { name: 'command-poll', scope: '  command: [echo, ready]\n', seconds: 30 },
  { name: 'incoming-changes', scope: '  paths: [src/]\n', seconds: 30 },
  { name: 'schedule', scope: '', seconds: 60 },
])('$name cadence', ({ name, scope, seconds }) => {
  it.each([
    { mode: 'source default', frontmatter: '', intervalSeconds: seconds },
    {
      mode: 'monitor override',
      frontmatter: 'cadence:\n  interval: 90s\n',
      intervalSeconds: 90,
    },
  ])(
    'paces acquisitions at the $mode',
    async ({ frontmatter, intervalSeconds }) => {
      const registry = new SourceRegistry();
      registerCoreSources(registry);
      const source = registry.get(name);
      if (!source) throw new Error(`Expected bundled source ${name}`);
      expect(source.defaultPollMs).toBe(seconds * 1000);
      const observe = vi
        .spyOn(source, 'observe')
        .mockResolvedValue({ observations: [] });
      const db = createDb(':memory:');
      const runtime = new AgentMonitorRuntime(new RuntimeStore(db), registry);
      const workspacePath = mkdtempSync(path.join(tmpdir(), 'source-cadence-'));
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const monitorsDir = path.join(workspacePath, 'monitors');
        const monitorDir = path.join(monitorsDir, 'cadence');
        mkdirSync(monitorDir, { recursive: true });
        writeFileSync(
          path.join(monitorDir, 'MONITOR.md'),
          `---\nwatch:\n  type: ${name}\n${scope}${frontmatter}---\nReport changes.\n`,
        );
        const start = Date.parse('2026-06-01T12:00:00Z');
        vi.setSystemTime(start);
        await runtime.tick(monitorsDir, workspacePath);
        expect(observe).toHaveBeenCalledOnce();

        const nextDue = start + intervalSeconds * 1000;
        vi.setSystemTime(nextDue - 1);
        await runtime.tick(monitorsDir, workspacePath);
        expect(observe).toHaveBeenCalledOnce();
        const doctor = await runtime.doctorReport({
          monitorsDir,
          workspacePath,
        });
        expect(doctor.monitors[0]).toMatchObject({
          cadence: `every ${String(intervalSeconds)}s`,
          due: false,
          nextDueAt: new Date(nextDue),
        });

        vi.setSystemTime(nextDue);
        await runtime.tick(monitorsDir, workspacePath);
        expect(observe).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
        observe.mockRestore();
        db.$client.close();
        rmSync(workspacePath, { recursive: true, force: true });
      }
    },
  );
});
