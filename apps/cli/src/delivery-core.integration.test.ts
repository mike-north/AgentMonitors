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
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { CHANNEL_DEFERRED_MARKER } from './channel-render.js';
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
  const registry = new SourceRegistry();
  const runtime = new AgentMonitorRuntime(store, registry);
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
  return {
    workspace,
    socketPath,
    runtime,
    server,
    sessionId,
    monitorEvent,
    registry,
  };
}

function channelHost(
  { workspace, socketPath }: ReturnType<typeof fixture>,
  daemonSocket = socketPath,
) {
  const dataHome = path.join(workspace, 'data');
  const transcript = path.join(workspace, `${HOST_SESSION}.jsonl`);
  writeFileSync(transcript, '');
  vi.stubEnv('XDG_DATA_HOME', dataHome);
  recordHostTranscriptPath(HOST_SESSION, transcript);
  const client = new Client({ name: 'delivery-fixture', version: '1.0.0' });
  const messages: string[] = [];
  client.fallbackNotificationHandler = async ({ method, params }) => {
    if (method !== 'notifications/claude/channel') return;
    const { content, meta } = params as {
      content: string;
      meta: Record<string, string>;
    };
    messages.push(content);
    const id = meta[CHANNEL_DELIVERY_ID_META_KEY];
    if (id) appendFileSync(transcript, channelTranscriptLine(HOST_SESSION, id));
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
      daemonSocket,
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
  return { client, transport, messages, stderr: () => stderr };
}

it('delivers through the legacy daemon protocol after selected preview is rejected (006 §2.2)', async () => {
  const f = fixture();
  const legacySocket = path.join(f.workspace, 'legacy.sock');
  const methods: string[] = [];
  const legacy = net.createServer((peer) => {
    const requests = createInterface({ input: peer });
    requests.once('line', (line) => {
      requests.close();
      const { method } = JSON.parse(line) as { method: string };
      methods.push(method);
      if (
        method === 'hook.previewSelected' ||
        method === 'hook.reserveSelected'
      ) {
        peer.end('{"id":"invalid","error":"Invalid JSON request."}\n');
        return;
      }
      const daemon = net.createConnection(f.socketPath);
      daemon.on('error', () => peer.destroy());
      peer.on('close', () => daemon.destroy());
      daemon.write(`${line}\n`);
      daemon.pipe(peer);
    });
  });
  const host = channelHost(f, legacySocket);
  try {
    const first = f.monitorEvent('A queued monitor update.', 60_000);
    await f.server.listen();
    await new Promise<void>((resolve, reject) => {
      legacy.once('error', reject);
      legacy.listen(legacySocket, resolve);
    });
    await host.client.connect(host.transport);
    const state = (id: string) =>
      f.runtime
        .listEvents({ sessionId: f.sessionId })
        .find((event) => event.id === id)?.deliveryState;
    await expect.poll(() => state(first.id)).toBe('claimed');
    const second = f.monitorEvent('A later monitor update.', 60_000);
    await expect.poll(() => state(second.id)).toBe('claimed');
    expect(host.messages).toEqual([
      expect.stringContaining('A queued monitor update.'),
      expect.stringContaining('A later monitor update.'),
    ]);
    expect(
      methods.filter((method) => method === 'hook.previewSelected'),
    ).toHaveLength(1);
    expect(methods).toContain('hook.reserve');
    expect(methods).not.toContain('hook.reserveSelected');
    expect(host.stderr().match(/using legacy delivery requests/g)).toHaveLength(
      1,
    );
  } finally {
    await host.client.close();
    if (legacy.listening)
      await new Promise<void>((resolve) => legacy.close(() => resolve()));
    await f.server.close();
    vi.unstubAllEnvs();
    rmSync(f.workspace, { recursive: true, force: true });
  }
}, 10_000);

it('keeps an idle channel session and its ephemeral watch active (002 §6.2)', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const f = fixture();
  const host = channelHost(f);
  const observe = vi.fn(async () => ({
    observations: [
      {
        title: 'A watch observed an update.',
        summary: 'The expected change arrived.',
        snapshotText: 'changed',
        objectKey: 'target',
      },
    ],
  }));
  try {
    f.registry.register({
      name: 'ephemeral-source',
      scopeSchema: {
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
      },
      observe,
    });
    f.runtime.declareEphemeralMonitor({
      sessionId: f.sessionId,
      source: 'ephemeral-source',
      scope: { target: 'fixture' },
    });
    const preview = vi.spyOn(f.runtime, 'previewDelivery');
    const session = () =>
      f.runtime.listSessions().find(({ id }) => id === f.sessionId);
    await f.server.listen();
    await host.client.connect(host.transport);
    await expect.poll(() => preview.mock.calls.length).toBeGreaterThan(1);
    const previousPolls = preview.mock.calls.length;
    const now = new Date(Math.floor(Date.now() / 1_000) * 1_000 + 31 * 60_000);
    vi.setSystemTime(now);
    await expect
      .poll(() => preview.mock.calls.length)
      .toBeGreaterThan(previousPolls);
    expect(session()?.lastActiveAt).toEqual(now);
    await f.runtime.tick(path.join(f.workspace, 'monitors'), f.workspace);
    expect(session()?.status).toBe('active');
    expect(f.runtime.listEphemeralMonitors(f.sessionId)).toHaveLength(1);
    expect(observe).toHaveBeenCalledTimes(1);
  } finally {
    await host.client.close();
    await f.server.close();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    rmSync(f.workspace, { recursive: true, force: true });
  }
}, 10_000);

it('marks a leased channel reminder when high work settles after reservation (006 §5.5)', async () => {
  const f = fixture();
  const host = channelHost(f);
  try {
    f.monitorEvent('A normal update.', 60_000, 'normal');
    const reserve = f.runtime.reserveDelivery.bind(f.runtime);
    vi.spyOn(f.runtime, 'reserveDelivery').mockImplementationOnce((...args) => {
      const reminder = reserve(...args);
      expect(reminder?.claim.events).toEqual([]);
      f.monitorEvent('A newly settled high update.', 60_000);
      return reminder;
    });
    await f.server.listen();
    await host.client.connect(host.transport);
    await expect
      .poll(() => host.messages[0])
      .toContain(CHANNEL_DEFERRED_MARKER);
    expect(host.messages[0]).toContain('Monitored changes are pending.');
    await expect
      .poll(() => host.messages[1])
      .toContain('A newly settled high update.');
  } finally {
    await host.client.close();
    await f.server.close();
    vi.unstubAllEnvs();
    rmSync(f.workspace, { recursive: true, force: true });
  }
}, 10_000);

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
        render: (claim, moreDeferred, cap, measure) => {
          const body = claim.events.length ? text(claim.events) : claim.message;
          const footer = reminderFooter(claim.coalescedReminder);
          const [event] = claim.events;
          const pending =
            !event && moreDeferred ? '\nMore work is pending.' : '';
          const content = body + footer + pending;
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

it('surfaces the measured reminder if the pending-work marker would exceed the cap (006 §2.2)', async () => {
  const f = fixture();
  try {
    await f.server.listen();
    f.monitorEvent('A normal update.', 60_000, 'normal');
    const reserve = f.runtime.reserveDelivery.bind(f.runtime);
    vi.spyOn(f.runtime, 'reserveDelivery').mockImplementationOnce((...args) => {
      const reminder = reserve(...args);
      expect(reminder?.claim.events).toEqual([]);
      f.monitorEvent('New high work.', 60_000);
      return reminder;
    });
    const { cycle, surface } = textRoute(f, { max: 30 });
    await expect(cycle()).resolves.toBe('surfaced');
    expect(surface).toHaveBeenCalledExactlyOnceWith({
      content: 'Monitored changes are pending.',
    });
    await expect(cycle()).resolves.toBe('surfaced');
    expect(surface).toHaveBeenLastCalledWith({ content: 'New high work.' });
  } finally {
    await f.server.close();
    rmSync(f.workspace, { recursive: true, force: true });
  }
});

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
    const f = fixture();
    const { workspace, runtime, server, sessionId, monitorEvent } = f;
    const host = channelHost(f);
    try {
      const event = monitorEvent('Host sees this update.', 60_000);
      const commit = runtime.commitDelivery.bind(runtime);
      const fault = vi
        .spyOn(runtime, 'commitDelivery')
        .mockImplementationOnce((...args) => {
          if (failure === 'after') commit(...args);
          throw new Error('Lost commit result');
        });
      await server.listen();

      await host.client.connect(host.transport);
      await expect
        .poll(host.stderr)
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
        await host.client.close();
        await server.close();
      } finally {
        vi.unstubAllEnvs();
        rmSync(workspace, { recursive: true, force: true });
      }
    }
  },
  10_000,
);
