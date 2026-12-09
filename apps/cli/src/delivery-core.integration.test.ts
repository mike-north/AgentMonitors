import {
  AgentMonitorRuntime,
  CHANNEL_DELIVERY_ID_META_KEY,
  RuntimeStore,
  SourceRegistry,
  createDb,
  type DeliveryEventSummary,
} from '@agentmonitors/core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { channelTranscriptLine } from './claude-channel-transcript.test-support.js';
import { createDaemonServer } from './daemon-ipc.js';
import { runDeliveryCycle } from './delivery-core.js';
import { recordHostTranscriptPath } from './host-evidence-record.js';
import { socketDeliveryReservationSource } from './reserve-sized-delivery.js';
import {
  commitDeliveryClient,
  preparePostDeliveryClient,
  reserveDeliveryClient,
  reserveSelectedDeliveryClient,
} from './runtime-client.js';
import { readTransportHeartbeats } from './transport-heartbeat.js';

const LIFECYCLE = 'turn-interruptible';
const HOST_SESSION = 'delivery-driver-session';

function fixture() {
  const workspace = mkdtempSync(path.join(tmpdir(), 'am-delivery-driver-'));
  const socketPath = path.join(workspace, 'daemon.sock');
  const store = new RuntimeStore(createDb(':memory:'));
  const runtime = new AgentMonitorRuntime(store, new SourceRegistry());
  const sessionId = runtime.openSession({
    adapter: 'claude-code',
    hostSessionId: HOST_SESSION,
    agentIdentity: HOST_SESSION,
    hookStatePath: path.join(workspace, 'hook.json'),
    workspacePath: workspace,
  }).id;
  const server = createDaemonServer({ runtime, socketPath });
  const monitorEvent = (body: string, ageMs: number) =>
    store.insertEvent({
      workspacePath: workspace,
      monitorId: 'monitor',
      sourceName: 'schedule',
      urgency: 'high',
      title: 'Monitor update',
      summary: body,
      body,
      payload: {},
      snapshotMetadata: {},
      snapshotText: null,
      diffText: null,
      objectKey: null,
      baselineStrategy: null,
      queryScope: {},
      tags: [],
      createdAt: new Date(Date.now() - ageMs),
    });
  return { workspace, socketPath, runtime, server, sessionId, monitorEvent };
}

it('leases the 2-byte event behind the 80-byte head on a 20-byte route (006 §2.2)', async () => {
  const { workspace, socketPath, runtime, server, sessionId, monitorEvent } =
    fixture();
  try {
    await server.listen();
    const oversized = monitorEvent('é'.repeat(40), 61_000);
    const small = monitorEvent('é', 60_000);
    const reserve = vi.spyOn(runtime, 'reserveDelivery');
    const text = (events: DeliveryEventSummary[]) =>
      events.map((event) => event.body).join('\n');
    const surface = vi.fn(async () => 'confirmed' as const);
    const cycle = () =>
      runDeliveryCycle(
        sessionId,
        LIFECYCLE,
        {
          ...socketDeliveryReservationSource(socketPath),
          preparePosts: (id, events, truncated) =>
            preparePostDeliveryClient(id, socketPath, events, truncated),
          commit: (id) => commitDeliveryClient(id, socketPath),
        },
        {
          renderReminderFooter: () => '',
          pack: (events, cap, measure) =>
            events.filter(
              (_event, index) =>
                measure(text(events.slice(0, index + 1))) <= cap,
            ).length,
          fit: (events, _deferred, cap, measure) => ({
            fits: measure(text(events)) <= cap,
            includedCount: 0,
          }),
          render: (claim) => ({
            payload: { content: text(claim.events) },
            presentedCount: claim.events.length,
          }),
        },
        {
          capabilities: {
            acceptsDirectPosts: true,
            contentLimit: { max: 20, unit: 'utf8-bytes' },
            lifecycles: [LIFECYCLE],
          },
          surface,
        },
      );

    await expect(cycle()).resolves.toBe('surfaced');
    await expect(cycle()).resolves.toBe('idle');
    expect(surface).toHaveBeenCalledExactlyOnceWith({ content: 'é' });
    expect(reserve).toHaveBeenCalledTimes(1);
    expect(
      reserve.mock.results[0]?.value?.claim.events.map(
        (event) => event.eventId,
      ),
    ).toEqual([small.id]);
    await expect(
      reserveSelectedDeliveryClient(sessionId, socketPath, [small.id]),
    ).resolves.toBeNull();
    const fallback = await reserveDeliveryClient(
      sessionId,
      LIFECYCLE,
      socketPath,
    );
    expect(fallback?.claim.events.map((event) => event.eventId)).toEqual([
      oversized.id,
    ]);
  } finally {
    await server.close();
    rmSync(workspace, { recursive: true, force: true });
  }
});

it.each(['before', 'after'] as const)(
  'reports an uncertain commit for a host-confirmed push when the daemon fails %s the write (006 §4.5.1)',
  async (failure) => {
    const { workspace, socketPath, runtime, server, sessionId, monitorEvent } =
      fixture();
    const client = new Client({ name: 'delivery-fixture', version: '1.0.0' });
    const dataHome = path.join(workspace, 'data');
    vi.stubEnv('XDG_DATA_HOME', dataHome);
    try {
      const transcript = path.join(workspace, `${HOST_SESSION}.jsonl`);
      writeFileSync(transcript, '');
      recordHostTranscriptPath(HOST_SESSION, transcript);
      const event = monitorEvent('Host sees this update.', 60_000);
      const commit = runtime.commitDelivery.bind(runtime);
      const fault = vi
        .spyOn(runtime, 'commitDelivery')
        .mockImplementationOnce((...args) => {
          if (failure === 'after') commit(...args);
          throw new Error('Lost commit result');
        });
      await server.listen();

      client.fallbackNotificationHandler = async ({ method, params }) => {
        if (method !== 'notifications/claude/channel') return;
        const { meta } = params as { meta: Record<string, string> };
        const id = meta[CHANNEL_DELIVERY_ID_META_KEY];
        if (id)
          appendFileSync(transcript, channelTranscriptLine(HOST_SESSION, id));
      };
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          path.resolve(import.meta.dirname, '../dist/index.cjs'),
          'channel',
          'serve',
          '--host-session-id',
          HOST_SESSION,
          '--workspace',
          workspace,
          '--socket',
          socketPath,
          '--poll-ms',
          '100',
        ],
        env: { XDG_DATA_HOME: dataHome },
        stderr: 'pipe',
      });
      let stderr = '';
      transport.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      await client.connect(transport);
      await expect
        .poll(() => stderr)
        .toContain('push confirmed but the commit outcome is uncertain');
      await expect
        .poll(
          () =>
            readTransportHeartbeats().find(
              (entry) => entry.transport === 'channel',
            )?.channelRoute?.state,
        )
        .toBe('confirmed');
      expect(fault).toHaveBeenCalledTimes(1);
      expect(
        runtime.listEvents({ sessionId }).find((entry) => entry.id === event.id)
          ?.deliveryState,
      ).toBe(failure === 'after' ? 'claimed' : 'unread');
    } finally {
      try {
        await client.close();
        await server.close();
      } finally {
        vi.unstubAllEnvs();
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  },
  10_000,
);
