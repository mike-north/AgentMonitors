import {
  AgentMonitorRuntime,
  CHANNEL_DELIVERY_ID_META_KEY,
  RuntimeStore,
  SourceRegistry,
  createDb,
  type DeliveryEventSummary,
  type DeliveryLifecycle,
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
  previewSelectedDeliveryClient,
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
  const monitorEvent = (
    body: string,
    ageMs: number,
    urgency: 'high' | 'normal' | 'low' = 'high',
    monitorId = 'monitor',
  ) =>
    store.insertEvent({
      workspacePath: workspace,
      monitorId,
      sourceName: 'schedule',
      urgency,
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

function textRoute(
  { socketPath, sessionId }: ReturnType<typeof fixture>,
  {
    max = 20,
    acceptsDirectPosts = true,
    canTruncateSingleEvent = false,
    lifecycle = LIFECYCLE,
  }: {
    max?: number;
    acceptsDirectPosts?: boolean;
    canTruncateSingleEvent?: boolean;
    lifecycle?: DeliveryLifecycle;
  } = {},
) {
  const client = {
    ...socketDeliveryReservationSource(socketPath),
    preparePosts: vi.fn((id: string, eventIds: string[], truncated?: string) =>
      preparePostDeliveryClient(id, socketPath, eventIds, truncated),
    ),
    commit: vi.fn((id: string) => commitDeliveryClient(id, socketPath)),
  };
  const text = (events: DeliveryEventSummary[]) =>
    events.map((event) => event.body).join('\n');
  const reminderFooter = (message: string | undefined) =>
    message ? `\n${message}` : '';
  const surface = vi.fn(async () => 'confirmed' as const);
  const cycle = () =>
    runDeliveryCycle(
      sessionId,
      lifecycle,
      client,
      {
        canTruncateSingleEvent,
        renderReminderFooter: reminderFooter,
        pack: (events, cap, measure) =>
          events.filter(
            (_event, index) => measure(text(events.slice(0, index + 1))) <= cap,
          ).length,
        fit: (events, _deferred, cap, measure) => {
          const fits =
            measure(text(events)) <= cap ||
            (canTruncateSingleEvent &&
              events.length === 1 &&
              measure('…') <= cap);
          return { fits, includedCount: fits ? events.length : 0 };
        },
        render: (claim, _deferred, cap, measure) => {
          const body = claim.events.length ? text(claim.events) : claim.message;
          const footer = reminderFooter(claim.coalescedReminder);
          const [event] = claim.events;
          const content = body + footer;
          if (
            canTruncateSingleEvent &&
            event &&
            claim.events.length === 1 &&
            measure(content) > cap
          ) {
            let prefix = '';
            for (const character of body) {
              if (measure(prefix + character + '…' + footer) > cap) break;
              prefix += character;
            }
            return {
              payload: { content: prefix + '…' + footer },
              presentedCount: 1,
              truncatedEventId: event.eventId,
            };
          }
          return {
            payload: { content },
            presentedCount: claim.events.length,
          };
        },
      },
      {
        capabilities: {
          acceptsDirectPosts,
          contentLimit: { max, unit: 'utf8-bytes' },
          lifecycles: [lifecycle],
        },
        surface,
      },
    );
  return { client, cycle, surface };
}

it('leases the 2-byte event behind the 80-byte head on a 20-byte route (006 §2.2)', async () => {
  const f = fixture();
  const { workspace, socketPath, runtime, server, sessionId, monitorEvent } = f;
  try {
    await server.listen();
    const oversized = monitorEvent('é'.repeat(40), 61_000);
    const small = monitorEvent('é', 60_000);
    const reserve = vi.spyOn(runtime, 'reserveDelivery');
    const { cycle, surface } = textRoute(f);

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
      reserveSelectedDeliveryClient(socketPath, {
        sessionId,
        lifecycle: LIFECYCLE,
        includeDirectPosts: true,
        eventIds: [small.id],
      }),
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

it('delivers a fitting monitor to a truncating no-post route (006 §2.2)', async () => {
  const f = fixture();
  try {
    await f.server.listen();
    const post = f.runtime.postMessage({
      sessionId: f.sessionId,
      body: 'A direct post.',
    });
    f.monitorEvent('é', 60_000);
    const reserve = vi.spyOn(f.runtime, 'reserveDelivery');
    const { client, cycle, surface } = textRoute(f, {
      acceptsDirectPosts: false,
      canTruncateSingleEvent: true,
    });
    await expect(cycle()).resolves.toBe('surfaced');
    expect(reserve).toHaveBeenCalledExactlyOnceWith(
      f.sessionId,
      LIFECYCLE,
      1,
      expect.objectContaining({ includeDirectPosts: false }),
    );
    expect(surface).toHaveBeenCalledExactlyOnceWith({ content: 'é' });
    expect(client.preparePosts).not.toHaveBeenCalled();
    const fallback = await reserveDeliveryClient(
      f.sessionId,
      LIFECYCLE,
      f.socketPath,
    );
    expect(fallback?.claim.events.map((event) => event.eventId)).toEqual([
      post.eventId,
    ]);
  } finally {
    await f.server.close();
    rmSync(f.workspace, { recursive: true, force: true });
  }
});

it('delivers a normal reminder while a direct post is pending on another route (006 §2.2)', async () => {
  const f = fixture();
  try {
    await f.server.listen();
    const normal = f.monitorEvent('A normal update.', 60_000, 'normal');
    const post = f.runtime.postMessage({
      sessionId: f.sessionId,
      body: 'A direct post.',
    });
    const { client, cycle, surface } = textRoute(f, {
      acceptsDirectPosts: false,
      max: 64 * 1024,
    });

    await expect(cycle()).resolves.toBe('surfaced');
    await expect(cycle()).resolves.toBe('idle');
    expect(surface).toHaveBeenCalledExactlyOnceWith({
      content: 'Monitored changes are pending.',
    });
    expect(client.preparePosts).not.toHaveBeenCalled();
    expect(f.runtime.listEvents({ sessionId: f.sessionId })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: normal.id, deliveryState: 'claimed' }),
        expect.objectContaining({ id: post.eventId, deliveryState: 'unread' }),
      ]),
    );
    const fallback = await reserveDeliveryClient(
      f.sessionId,
      LIFECYCLE,
      f.socketPath,
    );
    expect(fallback?.claim.events.map((event) => event.eventId)).toEqual([
      post.eventId,
    ]);
  } finally {
    await f.server.close();
    rmSync(f.workspace, { recursive: true, force: true });
  }
});

it.each([
  ['turn-interruptible', 'normal', false],
  ['turn-idle', 'low', false],
  ['turn-interruptible', 'normal', true],
] as const)(
  'leaves a 30-byte %s %s reminder unleased on a 20-byte route (singleton truncation: %s, 006 §2.2)',
  async (lifecycle, urgency, canTruncateSingleEvent) => {
    const f = fixture();
    try {
      await f.server.listen();
      f.monitorEvent('An update.', 60_000, urgency);
      const reserve = vi.spyOn(f.runtime, 'reserveDelivery');
      const { client, cycle, surface } = textRoute(f, {
        lifecycle,
        canTruncateSingleEvent,
      });

      await expect(cycle()).resolves.toBe('idle');
      await expect(cycle()).resolves.toBe('idle');
      expect(reserve).not.toHaveBeenCalled();
      expect(surface).not.toHaveBeenCalled();
      expect(client.commit).not.toHaveBeenCalled();
      const fallback = await reserveDeliveryClient(
        f.sessionId,
        lifecycle,
        f.socketPath,
      );
      expect(fallback?.claim).toMatchObject({
        urgency,
        message: 'Monitored changes are pending.',
        events: [],
      });
    } finally {
      await f.server.close();
      rmSync(f.workspace, { recursive: true, force: true });
    }
  },
);

it('keeps settled high work available when it replaces a sized standalone reminder (006 §2.2)', async () => {
  const f = fixture();
  try {
    await f.server.listen();
    f.monitorEvent('A normal update.', 60_000, 'normal');
    const { client, cycle, surface } = textRoute(f, {
      max: 64,
      acceptsDirectPosts: false,
      canTruncateSingleEvent: true,
    });
    const reserve = client.reserve;
    const release = vi.spyOn(client, 'release');
    const race = vi
      .spyOn(client, 'reserve')
      .mockImplementationOnce(async (selection, constraints) => {
        expect(constraints).toEqual({
          expectedReminder: expect.objectContaining({
            urgency: 'normal',
            message: 'Monitored changes are pending.',
            unreadCounts: { low: 0, normal: 1, high: 0, total: 1 },
            events: [],
          }),
          maxEvents: undefined,
          eventIds: undefined,
        });
        const first = f.monitorEvent('a'.repeat(40), 61_000, 'high', 'first');
        const second = f.monitorEvent('b'.repeat(40), 60_000, 'high', 'second');
        const result = await reserve(selection, constraints);
        expect(result).toBeNull();

        const concurrent = await reserveDeliveryClient(
          f.sessionId,
          LIFECYCLE,
          f.socketPath,
        );
        expect(concurrent?.claim.events.map((event) => event.eventId)).toEqual([
          first.id,
          second.id,
        ]);
        expect(concurrent?.claim.coalescedNormalCount).toBe(1);
        return result;
      });

    await expect(cycle()).resolves.toBe('idle');
    expect(race).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(surface).not.toHaveBeenCalled();
    expect(client.commit).not.toHaveBeenCalled();
  } finally {
    await f.server.close();
    rmSync(f.workspace, { recursive: true, force: true });
  }
});

it('declines a reminder whose visible claim changed after sizing (006 §2.2)', async () => {
  const f = fixture();
  try {
    await f.server.listen();
    f.monitorEvent('An update.', 60_000, 'normal');
    const selection = {
      sessionId: f.sessionId,
      lifecycle: LIFECYCLE,
      includeDirectPosts: false,
    };
    const expectedReminder = await previewSelectedDeliveryClient(
      f.socketPath,
      selection,
    );
    expect(expectedReminder?.unreadCounts.normal).toBe(1);
    const request = { ...selection, eventIds: [], expectedReminder };
    f.runtime.postMessage({ sessionId: f.sessionId, body: 'A direct post.' });
    const measured = await reserveSelectedDeliveryClient(f.socketPath, request);
    expect(measured?.claim).toEqual(expectedReminder);
    if (!measured) throw new Error('Missing reminder reservation');
    await socketDeliveryReservationSource(f.socketPath).release(
      measured.reservationId,
    );
    f.monitorEvent('One more update.', 59_000, 'normal');
    await expect(
      reserveSelectedDeliveryClient(f.socketPath, request),
    ).resolves.toBeNull();
    const updated = await reserveSelectedDeliveryClient(
      f.socketPath,
      selection,
    );
    expect(updated?.claim).toMatchObject({
      urgency: 'normal',
      unreadCounts: { normal: 2 },
    });
  } finally {
    await f.server.close();
    rmSync(f.workspace, { recursive: true, force: true });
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
