import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  createDb,
  parseMonitorFile,
  resolveMonitorCadence,
} from '@agentmonitors/core';
import apiPoll from '@agentmonitors/source-api-poll';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { registerCoreSources } from './sources.js';

function cadenceFixture(registry: SourceRegistry, frontmatter: string) {
  const db = createDb(':memory:');
  const runtime = new AgentMonitorRuntime(new RuntimeStore(db), registry);
  const workspacePath = mkdtempSync(path.join(tmpdir(), 'source-cadence-'));
  onTestFinished(() => {
    vi.useRealTimers();
    db.$client.close();
    rmSync(workspacePath, { recursive: true, force: true });
  });
  const monitorsDir = path.join(workspacePath, 'monitors');
  const monitorDir = path.join(monitorsDir, 'cadence');
  const monitorPath = path.join(monitorDir, 'MONITOR.md');
  const monitorText = `---\n${frontmatter}---\nReport changes.\n`;
  mkdirSync(monitorDir, { recursive: true });
  writeFileSync(monitorPath, monitorText);

  const start = Date.parse('2026-06-01T12:00:00Z');
  vi.useFakeTimers({ toFake: ['Date'] });
  return {
    start,
    runtime,
    monitorsDir,
    workspacePath,
    monitorPath,
    tickAt(elapsedMs: number) {
      vi.setSystemTime(start + elapsedMs);
      return runtime.tick(monitorsDir, workspacePath);
    },
  };
}

describe.each([
  { name: 'file-fingerprint', scope: '  globs: ["*.txt"]\n', seconds: 30 },
  { name: 'api-poll', scope: '  url: https://example.com\n', seconds: 300 },
  { name: 'command-poll', scope: '  command: [echo, ready]\n', seconds: 30 },
  { name: 'incoming-changes', scope: '  paths: [src/]\n', seconds: 30 },
  // A schedule has no source-default mode: a bare one is rejected.
  { name: 'schedule', scope: '', seconds: undefined },
])('$name cadence', ({ name, scope, seconds }) => {
  it.each(
    [
      { mode: 'source default', frontmatter: '', intervalSeconds: seconds },
      {
        mode: 'monitor override',
        frontmatter: 'cadence:\n  interval: 90s\n',
        intervalSeconds: 90,
      },
      {
        mode: 'legacy watch.interval',
        frontmatter: '  interval: 45s\n',
        intervalSeconds: 45,
      },
    ].filter(
      (row): row is typeof row & { intervalSeconds: number } =>
        row.intervalSeconds !== undefined,
    ),
  )(
    'paces acquisitions at the $mode',
    async ({ frontmatter, intervalSeconds }) => {
      const registry = new SourceRegistry();
      registerCoreSources(registry);
      const source = registry.get(name);
      if (!source) throw new Error(`Expected bundled source ${name}`);
      expect(source.defaultPollMs).toBe((seconds ?? 300) * 1000);
      const observe = vi
        .spyOn(source, 'observe')
        .mockResolvedValue({ observations: [] });
      onTestFinished(() => observe.mockRestore());
      const { start, runtime, monitorsDir, workspacePath, tickAt } =
        cadenceFixture(
          registry,
          `watch:\n  type: ${name}\n${scope}${frontmatter}`,
        );

      await tickAt(0);
      expect(observe).toHaveBeenCalledOnce();

      const intervalMs = intervalSeconds * 1000;
      await tickAt(intervalMs - 1);
      expect(observe).toHaveBeenCalledOnce();
      const doctor = await runtime.doctorReport({ monitorsDir, workspacePath });
      expect(doctor.monitors[0]).toMatchObject({
        cadence: `every ${String(intervalSeconds)}s`,
        due: false,
        nextDueAt: new Date(start + intervalMs),
      });

      await tickAt(intervalMs);
      expect(observe).toHaveBeenCalledTimes(2);
    },
  );
});

it.each(['api-poll', 'legacy-api-alias'])(
  'keeps an older API plugin registered as %s on its five-minute cadence',
  async (sourceName) => {
    // The older API plugin has the same source implementation without this field.
    const legacyApiPoll = { ...apiPoll, name: sourceName };
    delete legacyApiPoll.defaultPollMs;
    const registry = new SourceRegistry();
    registry.register(legacyApiPoll);

    const requests: number[] = [];
    const server = createServer((_request, response) => {
      requests.push(Date.now());
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end('{}');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    onTestFinished(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        }),
    );
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Expected a TCP port');
    const { start, monitorPath, tickAt } = cadenceFixture(
      registry,
      `watch:\n  type: ${sourceName}\n  url: http://127.0.0.1:${String(address.port)}/\n`,
    );

    for (const elapsedMs of [0, 30_000, 60_000, 90_000, 299_999]) {
      await tickAt(elapsedMs);
    }
    expect(requests).toEqual([start]);
    await tickAt(300_000);
    expect(requests).toEqual([start, start + 300_000]);
    const parsed = parseMonitorFile(monitorPath);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(resolveMonitorCadence(parsed.monitor.frontmatter)).toEqual({
      kind: 'interval',
      intervalMs: 300_000,
      description: 'every 300s',
    });
  },
);

it('reports a schedule without a cron as skipped instead of firing it', async () => {
  const registry = new SourceRegistry();
  registerCoreSources(registry);
  const { tickAt } = cadenceFixture(registry, 'watch:\n  type: schedule\n');

  const result = await tickAt(0);
  expect(result.emittedEventIds).toEqual([]);
  expect(result.skippedMonitors).toMatchObject([
    {
      monitorId: 'cadence',
      validationError: expect.stringContaining(
        'a schedule monitor needs cadence.cron/watch.cron or an explicit interval',
      ) as string,
    },
  ]);
});
