/** Exercise the hook boundary and durable delivery state for both host adapters. */
import { confirmingHost } from './channel-push-confirmation.test-support.js';
import { spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  claudeCodeAdapter,
  codexAdapter,
  createDb,
} from '@agentmonitors/core';
import type { Urgency } from '@agentmonitors/core';
import scheduleSource from '@agentmonitors/source-schedule';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createDaemonServer } from './daemon-ipc.js';
import { writeLocalState } from './local-state.js';
import { CodexDelivery } from './codex-delivery.js';
import { runChannelDeliveryCycle } from './commands/channel.js';
import { FakeCodex } from './test-support/fake-codex.js';
import {
  assertTransportEvidence,
  reservationEvidence,
} from './test-support/parity-transport-evidence.js';
import { observeRuntime } from './test-support/parity-runtime-observer.js';

/** Resolve the currently serving runtime after each fixture restart. */
const fixtureRuntimes = new Map<
  string,
  () => ReturnType<typeof observeRuntime<AgentMonitorRuntime>>
>();

/** Host trigger differences do not alter the shared claim and acknowledgement rules. */
const hosts = [
  {
    name: 'claude' as const,
    adapter: claudeCodeAdapter,
    normalPush: 'active',
    interruptEvent: 'UserPromptSubmit',
    interruptEvents: ['UserPromptSubmit'],
  },
  {
    name: 'codex' as const,
    adapter: codexAdapter,
    normalPush: 'idle',
    interruptEvent: 'PreToolUse',
    interruptEvents: ['UserPromptSubmit', 'PreToolUse', 'PostToolUse'],
  },
];

/** Derive Codex input fields from the recorded hook sightings, substituting fixture values. */
function payload(
  host: string,
  event: string,
  workspace: string,
  session: string,
): string {
  if (host === 'claude') {
    return JSON.stringify({
      session_id: session,
      hook_event_name: event,
      cwd: workspace,
    });
  }
  // The artifact records the field set observed in the Codex 0.172.0 hook stdin:
  // experiments/host-probe/results/codex-cli-0.172.0.json, hooks.<event>.stdinFields.
  const artifact = JSON.parse(
    readFileSync(
      new URL(
        '../../../experiments/host-probe/results/codex-cli-0.172.0.json',
        import.meta.url,
      ),
      'utf8',
    ),
  ) as {
    hooks: Record<string, { stdinFields: string[] }>;
  };
  const fields = artifact.hooks[event]?.stdinFields;
  if (!fields) throw new Error(`No recorded Codex fields for ${event}`);
  const values: Record<string, unknown> = {
    cwd: workspace,
    hook_event_name: event,
    session_id: session,
    model: 'fixture',
    permission_mode: 'default',
    source: 'startup',
    reason: 'other',
    transcript_path: path.join(workspace, 'transcript.jsonl'),
    prompt: 'fixture',
    turn_id: 'turn',
    tool_name: 'fixture',
    tool_input: {},
    tool_use_id: 'tool',
    tool_response: {},
  };
  return JSON.stringify(
    Object.fromEntries(
      fields.map((field) => {
        if (!(field in values))
          throw new Error(`Missing fixture value for ${field}`);
        return [field, values[field]];
      }),
    ),
  );
}

/** Install workspace configuration and put the built CLI on the hook's PATH. */
async function setupHooks(host: string, workspace: string): Promise<void> {
  const bin = path.join(workspace, 'test-bin');
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(workspace, 'hook-process-cwd'), { recursive: true });
  symlinkSync(
    path.resolve(import.meta.dirname, '../dist/index.cjs'),
    path.join(bin, 'agentmonitors'),
  );
  await cli(
    workspace,
    host === 'codex'
      ? ['init', '--host', 'codex', '--enable-only']
      : ['init', '--enable-only'],
  );
}

/** Run the installed hook command, with the payload workspace distinct from process cwd. */
async function deliver(
  host: string,
  workspace: string,
  session: string,
  event: string,
  action: 'deliver' | 'start' | 'end' = 'deliver',
): Promise<string> {
  const hooksPath =
    host === 'codex'
      ? path.join(workspace, '.codex', 'hooks.json')
      : path.resolve(
          import.meta.dirname,
          '../../../agent-plugins/agentmonitors/hooks/hooks.json',
        );
  const config = JSON.parse(readFileSync(hooksPath, 'utf8')) as {
    hooks: Record<string, { hooks: { type: string; command: string }[] }[]>;
  };
  const command = config.hooks[event]?.[0]?.hooks[0]?.command;
  if (!command)
    throw new Error(`Missing installed ${host} ${event} hook (${action})`);
  const debug = action === 'deliver';
  const invocation = !debug
    ? command
    : host === 'codex'
      ? `${command} --debug`
      : command.replace(
          'agentmonitors hook deliver',
          'agentmonitors hook deliver --debug',
        );
  const getRuntime = fixtureRuntimes.get(workspace);
  if (!getRuntime) throw new Error('Missing fixture runtime');
  const observer = getRuntime();
  const runtime = observer.runtime;
  const adapter = host === 'codex' ? 'codex' : 'claude-code';
  const priorSession = runtime
    .listSessions()
    .find((item) => item.adapter === adapter && item.hostSessionId === session);
  // Observe daemon-dispatched calls for this invocation only.
  const callOffset = observer.calls.length;
  const child = spawn('/bin/sh', ['-c', invocation], {
    cwd: path.join(workspace, 'hook-process-cwd'),
    env: {
      ...process.env,
      PATH: `${path.join(workspace, 'test-bin')}${path.delimiter}${process.env['PATH'] ?? ''}`,
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.end(payload(host, event, workspace, session));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  const calls = observer.calls.slice(callOffset);
  const failure = calls.find((call) => call.outcome === 'threw');
  const openCall = calls.find(
    (call) =>
      call.method === 'openSession' &&
      z
        .object({
          adapter: z.literal(adapter),
          hostSessionId: z.literal(session),
          workspacePath: z.literal(workspace),
        })
        .safeParse(call.args[0]).success,
  );
  const openedId =
    openCall?.outcome === 'returned'
      ? z.object({ id: z.string() }).safeParse(openCall.value).data?.id
      : undefined;
  const expectedId = action === 'start' ? openedId : priorSession?.id;
  const lifecycle = action === 'start' ? 'post-compact' : 'turn-interruptible';
  const reservation = reservationEvidence(calls, expectedId, lifecycle);
  const close =
    expectedId === undefined
      ? undefined
      : calls.find(
          (call) =>
            call.method === 'closeSession' && call.args[0] === expectedId,
        );
  assertTransportEvidence({
    stage: action,
    stderr,
    evaluated: calls.length > 0,
    evaluationComplete:
      action === 'end'
        ? close?.outcome === 'returned'
        : reservation.evaluationComplete &&
          (action !== 'start' || openCall?.outcome === 'returned'),
    ...(failure?.outcome === 'threw'
      ? { runtimeFailure: { method: failure.method, error: failure.error } }
      : {}),
    outputVisible: action !== 'end' && stdout.trim() !== '',
    reservationOffered: action !== 'end' && reservation.reservationOffered,
    committed: action !== 'end' && reservation.committed,
  });
  expect(code, stderr).toBe(0);
  if (debug && stderr.includes('internal error swallowed'))
    throw new Error(`Hook diagnostic: ${stderr}`);
  if (!stdout.trim()) return '';
  const output: unknown = JSON.parse(stdout);
  expect(output).toMatchObject({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: expect.any(String),
    },
  });
  const envelope = output as {
    hookSpecificOutput: { additionalContext: string };
  };
  return envelope.hookSpecificOutput.additionalContext;
}

/** Invoke session-scoped CLI verbs against the same daemon as hook delivery. */
async function cli(workspace: string, args: string[]): Promise<string> {
  const child = spawn(
    process.execPath,
    [path.resolve(import.meta.dirname, '../dist/index.cjs'), ...args],
    { cwd: workspace },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.end();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  expect(code, stderr).toBe(0);
  return stdout;
}

/**
 * Execute the acknowledgement instruction carried by the displayed context.
 * A Claude reminder leaves the ids to the recipient (006 §5.1.1), so those are
 * passed as `listedIds`.
 */
async function acknowledgeDisplayed(
  workspace: string,
  context: string,
  listedIds: readonly string[] = [],
): Promise<void> {
  const template =
    /^When handled, acknowledge: (agentmonitors events ack [^\n]+)$/m.exec(
      context,
    )?.[1] ?? /`(agentmonitors events ack [^`]+)`/.exec(context)?.[1];
  if (!template)
    throw new Error('No acknowledgement instruction in delivered context');
  const command = template.replace('<ids>', listedIds.join(','));
  const child = spawn('/bin/sh', ['-c', command], {
    cwd: path.join(workspace, 'hook-process-cwd'),
    env: {
      ...process.env,
      PATH: `${path.join(workspace, 'test-bin')}${path.delimiter}${process.env['PATH'] ?? ''}`,
    },
  });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdout.resume();
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  expect(code, stderr).toBe(0);
}

describe.each(hosts)(
  'delivery parity: $name (standalone normal push: $normalPush)',
  (host) => {
    it('honors standalone normal push timing without changing claim semantics', async () => {
      const workspace = mkdtempSync(path.join(tmpdir(), 'parity-push-'));
      const socket = path.join(workspace, 's');
      const controlSocket = path.join(workspace, 'c');
      const db = createDb(path.join(workspace, 'state.db'));
      const store = new RuntimeStore(db);
      const runtime = new AgentMonitorRuntime(store, new SourceRegistry(), [
        host.adapter,
      ]);
      const observer = observeRuntime(runtime);
      const server = createDaemonServer({
        runtime: observer.runtime,
        socketPath: socket,
      });
      fixtureRuntimes.set(workspace, () => observer);
      const fake = new FakeCodex(controlSocket);
      let transport: CodexDelivery | undefined;
      try {
        await server.listen();
        await setupHooks(host.name, workspace);
        writeLocalState(workspace, { enabled: true, socket });
        const session = runtime.openSession(
          host.adapter.createSessionInput({
            hostSessionId: 'lead',
            workspacePath: workspace,
          }),
        ).id;
        const eventData = {
          workspacePath: workspace,
          monitorId: 'normal',
          sourceName: 'manual',
          urgency: 'normal' as const,
          title: 'normal',
          body: 'Inspect normal',
          summary: 'normal',
          payload: {},
          snapshotMetadata: {},
          snapshotText: null,
          diffText: null,
          objectKey: 'normal',
          baselineStrategy: 'incremental' as const,
          queryScope: {},
          tags: [],
          createdAt: new Date(),
        };
        const event = store.insertEvent(eventData).id;
        // 002 §9.2: independent normal events share one reminder batch.
        const batchPeer = store.insertEvent({
          ...eventData,
          monitorId: 'normal-peer',
          objectKey: 'normal-peer',
          title: 'normal-peer',
        }).id;
        // 002 §11.5 permits Claude's active channel reminder, but Codex defers it.
        if (host.normalPush === 'active') {
          const claims: { urgency: string | undefined; message: string }[] = [];
          expect(
            await runChannelDeliveryCycle(
              session,
              socket,
              async (claim) => {
                claims.push({ urgency: claim.urgency, message: claim.message });
              },
              confirmingHost,
            ),
          ).toBe('surfaced');
          expect(claims).toEqual([
            { urgency: 'normal', message: 'Monitored changes are pending.' },
          ]);
        } else {
          await fake.listen();
          fake.threads.set('lead', { cwd: workspace, turnId: 'active-turn' });
          transport = new CodexDelivery(runtime, {
            controlSocketPath: controlSocket,
            daemonSocketPath: socket,
            workspacePath: workspace,
          });
          await transport.poll();
          expect(fake.surfaces).toEqual([]);
          expect(
            runtime.listEvents({ sessionId: session })[0]?.deliveryState,
          ).toBe('unread');
          // 002 §11.5: the pinned host cannot enforce idle injection; the hook remains eligible.
          fake.threads.set('lead', { cwd: workspace });
          await transport.poll();
          expect(fake.surfaces).toEqual([]);
          expect(
            await deliver(host.name, workspace, 'lead', host.interruptEvent),
          ).toContain('Monitored changes are pending.');
        }
        expect(
          runtime.listEvents({ sessionId: session, unreadOnly: true }),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: event, deliveryState: 'claimed' }),
            expect.objectContaining({
              id: batchPeer,
              deliveryState: 'claimed',
            }),
          ]),
        );
        expect(
          runtime.listEvents({ sessionId: session, unreadOnly: true }),
        ).toHaveLength(2);
        expect(
          await deliver(host.name, workspace, 'lead', host.interruptEvent),
        ).toBe('');
        // 002 §9.2: a prior unacknowledged claim cannot suppress a fresh batch.
        const fresh = store.insertEvent({
          ...eventData,
          objectKey: 'normal-next',
          title: 'normal-next',
        }).id;
        expect(
          await deliver(host.name, workspace, 'lead', host.interruptEvent),
        ).not.toBe('');
        expect(
          runtime.listEvents({ sessionId: session, unreadOnly: true }),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: event, deliveryState: 'claimed' }),
            expect.objectContaining({
              id: batchPeer,
              deliveryState: 'claimed',
            }),
            expect.objectContaining({ id: fresh, deliveryState: 'claimed' }),
          ]),
        );
        runtime.acknowledgeSession(session, [event, batchPeer]);
        expect(
          runtime.listEvents({ sessionId: session, unreadOnly: true }),
        ).toEqual([
          expect.objectContaining({ id: fresh, deliveryState: 'claimed' }),
        ]);
        runtime.acknowledgeSession(session, [fresh]);
        expect(
          runtime.listEvents({ sessionId: session, unreadOnly: true }),
        ).toEqual([]);
        // Each installed context trigger must reach the same registered lead.
        for (const trigger of host.interruptEvents) {
          const triggerEvent = store.insertEvent({
            ...eventData,
            monitorId: `trigger-${trigger}`,
            objectKey: `trigger-${trigger}`,
          }).id;
          const visible = await deliver(host.name, workspace, 'lead', trigger);
          expect(visible).toContain('Monitored changes are pending.');
          expect(
            runtime.listEvents({ sessionId: session, unreadOnly: true }),
          ).toEqual([
            expect.objectContaining({
              id: triggerEvent,
              deliveryState: 'claimed',
            }),
          ]);
          await acknowledgeDisplayed(workspace, visible, [triggerEvent]);
          expect(
            runtime.listEvents({ sessionId: session, unreadOnly: true }),
          ).toEqual([]);
        }
        if (host.normalPush === 'idle') {
          // 002 §9.1 and 006 §11.8: settled high work steers an active turn.
          fake.threads.set('lead', { cwd: workspace, turnId: 'active-turn' });
          const high = store.insertEvent({
            ...eventData,
            monitorId: 'push-high',
            objectKey: 'push-high',
            urgency: 'high',
            title: 'push-high',
            body: 'Inspect the pushed change.',
            createdAt: new Date(Date.now() - 16_000),
          }).id;
          const coalesced = store.insertEvent({
            ...eventData,
            monitorId: 'push-normal',
            objectKey: 'push-normal',
            title: 'push-normal',
          }).id;
          if (!transport) throw new Error('Codex transport is missing');
          await transport.poll();
          expect(fake.surfaces).toHaveLength(1);
          expect(fake.surfaces[0]).toMatchObject({
            method: 'turn/steer',
            params: { threadId: 'lead', expectedTurnId: 'active-turn' },
          });
          const pushed = z
            .object({
              input: z.tuple([
                z.object({ type: z.literal('text'), text: z.string() }),
              ]),
            })
            .parse(fake.surfaces[0]?.params).input[0].text;
          expect(pushed).toContain('push-high');
          expect(pushed).toContain('Monitored changes are pending.');
          expect(pushed).toContain('Inspect unread work with');
          expect(pushed).toContain('agentmonitors events list');
          expect(pushed).toContain('then select the event IDs you handled');
          expect(pushed).toContain('events ack');
          expect(pushed).toContain('--event-ids');
          expect(
            runtime.listEvents({ sessionId: session, unreadOnly: true }),
          ).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: high, deliveryState: 'claimed' }),
              expect.objectContaining({
                id: coalesced,
                deliveryState: 'claimed',
              }),
            ]),
          );
          await acknowledgeDisplayed(workspace, pushed);
          expect(
            runtime.listEvents({ sessionId: session, unreadOnly: true }),
          ).toEqual([
            expect.objectContaining({
              id: coalesced,
              deliveryState: 'claimed',
            }),
          ]);
          const listCommand = /`(agentmonitors events list [^`]+)`/.exec(
            pushed,
          )?.[1];
          if (!listCommand)
            throw new Error('No unread-discovery command in pushed reminder');
          const child = spawn('/bin/sh', ['-c', listCommand], {
            cwd: path.join(workspace, 'hook-process-cwd'),
            env: {
              ...process.env,
              PATH: `${path.join(workspace, 'test-bin')}${path.delimiter}${process.env['PATH'] ?? ''}`,
            },
          });
          let listOutput = '';
          let listError = '';
          child.stdout.on('data', (chunk: Buffer) => {
            listOutput += chunk.toString();
          });
          child.stderr.on('data', (chunk: Buffer) => {
            listError += chunk.toString();
          });
          child.stdin.end();
          const listCode = await new Promise<number | null>(
            (resolve, reject) => {
              child.on('error', reject);
              child.on('close', resolve);
            },
          );
          expect(listCode, listError).toBe(0);
          expect(listOutput).toContain(coalesced);
          expect(listOutput).toContain('push-normal');
          expect(listOutput).not.toContain(high);
          const low = store.insertEvent({
            ...eventData,
            monitorId: 'push-low',
            objectKey: 'push-low',
            urgency: 'low',
            title: 'push-low',
          }).id;
          fake.threads.set('lead', { cwd: workspace });
          await transport.poll();
          expect(fake.surfaces).toHaveLength(1);
          expect(
            runtime
              .listEvents({ sessionId: session })
              .find((item) => item.id === low)?.deliveryState,
          ).toBe('unread');
          const fallback = await deliver(
            host.name,
            workspace,
            'lead',
            'SessionStart',
            'start',
          );
          expect(fallback).toContain('push-low');
          expect(
            runtime
              .listEvents({ sessionId: session })
              .find((item) => item.id === low)?.deliveryState,
          ).toBe('claimed');
        }
      } finally {
        fixtureRuntimes.delete(workspace);
        transport?.close();
        await fake.close();
        await server.close();
        (db as unknown as { $client: { close(): void } }).$client.close();
        rmSync(workspace, { recursive: true, force: true });
      }
    }, 30_000);

    it('preserves lead-only unread, claimed and acknowledged state across restart', async () => {
      const workspace = mkdtempSync(path.join(tmpdir(), 'parity-'));
      const socket = path.join(workspace, 's');
      const dbPath = path.join(workspace, 'state.db');
      let decisionNow = new Date();
      const connections: { close(): void }[] = [];
      const openRuntime = () => {
        const db = createDb(dbPath);
        connections.push(
          (db as unknown as { $client: { close(): void } }).$client,
        );
        const store = new RuntimeStore(db);
        const sources = new SourceRegistry();
        sources.register(scheduleSource);
        return {
          store,
          runtime: new AgentMonitorRuntime(
            store,
            sources,
            [host.adapter],
            undefined,
            {
              deliveryDecisionNow: () => decisionNow,
            },
          ),
        };
      };
      let current = openRuntime();
      let observer = observeRuntime(current.runtime);
      fixtureRuntimes.set(workspace, () => observer);
      let server = createDaemonServer({
        runtime: observer.runtime,
        socketPath: socket,
      });
      try {
        await server.listen();
        await setupHooks(host.name, workspace);
        writeLocalState(workspace, { enabled: true, socket });
        await deliver(host.name, workspace, 'lead', 'SessionStart', 'start');
        const leadSession = current.runtime
          .listSessions()
          .find((session) => session.hostSessionId === 'lead');
        expect(leadSession).toMatchObject({
          adapter: host.adapter.name,
          role: 'lead',
          status: 'active',
        });
        if (!leadSession)
          throw new Error('Hook did not register a lead session');
        const lead = leadSession.id;
        const sibling = current.runtime.openSession(
          host.adapter.createSessionInput({
            hostSessionId: 'sibling',
            workspacePath: workspace,
          }),
        ).id;
        // 006 §11.5 and 007 §4: declarations use the session registered by the host hook.
        const declared = JSON.parse(
          await cli(workspace, [
            'watch',
            'declare',
            'schedule',
            '--session',
            lead,
            '--scope',
            'cron=* * * * *',
            '--instruction',
            'Inspect the schedule.',
            '--socket',
            socket,
            '--format',
            'json',
          ]),
        ) as { id: string; sessionId: string };
        expect(declared).toMatchObject({
          sessionId: lead,
          id: expect.stringContaining(`ephemeral:${lead}/`),
        });
        expect(
          JSON.parse(
            await cli(workspace, [
              'watch',
              'list',
              '--session',
              sibling,
              '--socket',
              socket,
              '--format',
              'json',
            ]),
          ),
        ).toEqual([]);
        expect(
          JSON.parse(
            await cli(workspace, [
              'watch',
              'list',
              '--session',
              lead,
              '--socket',
              socket,
              '--format',
              'json',
            ]),
          ),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: declared.id }),
          ]),
        );
        // 007 §4.6: a declared watch observes and delivers only to its owner.
        const monitorsDir = path.join(workspace, '.claude', 'monitors');
        mkdirSync(monitorsDir, { recursive: true });
        await current.runtime.tick(monitorsDir, workspace);
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toEqual([
          expect.objectContaining({
            monitorId: declared.id,
            deliveryState: 'unread',
          }),
        ]);
        expect(
          current.runtime.listEvents({ sessionId: sibling, unreadOnly: true }),
        ).toEqual([]);
        const watchContext = await deliver(
          host.name,
          workspace,
          'lead',
          host.interruptEvent,
        );
        expect(watchContext).toContain('Monitored changes are pending.');
        await acknowledgeDisplayed(
          workspace,
          watchContext,
          current.runtime
            .listEvents({ sessionId: lead, unreadOnly: true })
            .map((event) => event.id),
        );
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toEqual([]);
        await cli(workspace, [
          'watch',
          'cancel',
          declared.id,
          '--session',
          lead,
          '--socket',
          socket,
          '--format',
          'json',
        ]);
        expect(
          JSON.parse(
            await cli(workspace, [
              'watch',
              'list',
              '--session',
              lead,
              '--socket',
              socket,
              '--format',
              'json',
            ]),
          ),
        ).toEqual([]);
        const sub = current.runtime.openSession(
          host.adapter.createSessionInput({
            hostSessionId: 'sub',
            workspacePath: workspace,
            role: 'subagent',
          }),
        ).id;
        const insert = (urgency: Urgency, key: string, age: number) =>
          current.store.insertEvent({
            workspacePath: workspace,
            monitorId: key,
            sourceName: 'manual',
            urgency,
            title: key,
            body: `Inspect ${key}`,
            summary: key,
            payload: {},
            snapshotMetadata: {},
            snapshotText: null,
            diffText: null,
            objectKey: key,
            baselineStrategy: 'incremental',
            queryScope: {},
            tags: [],
            createdAt: new Date(decisionNow.getTime() - age),
          }).id;
        // 002 §6 and §9: only leads receive projections; high settles for 15 seconds.
        // 002 §9.1 fixes the settle boundary at 15 seconds, inclusive.
        // The latest instant in a stored second is eligible at this boundary.
        decisionNow = new Date(Math.floor(Date.now() / 1_000) * 1_000 + 999);
        const high = insert('high', 'high-settled', 15_000);
        const normal = insert('normal', 'normal', 20_000);
        const low = insert('low', 'low', 20_000);
        expect(current.runtime.listEvents({ sessionId: sub })).toEqual([]);
        expect(
          await deliver(host.name, workspace, 'sub', host.interruptEvent),
        ).toBe('');
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toHaveLength(3);
        const first = await deliver(
          host.name,
          workspace,
          'lead',
          host.interruptEvent,
        );
        expect(first).toContain('high-settled');
        expect(first).toContain('Monitored changes are pending.');
        expect(
          current.runtime
            .listEvents({ sessionId: lead })
            .find((event) => event.id === high)?.deliveryState,
        ).toBe('claimed');
        // 002 §9.1.1 coalesces a pending normal reminder with settled high work.
        expect(
          current.runtime
            .listEvents({ sessionId: lead })
            .find((event) => event.id === normal)?.deliveryState,
        ).toBe('claimed');
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toHaveLength(3);
        // 002 §9.3: low remains pending until its eligible lifecycle or recap.
        expect(
          current.runtime
            .listEvents({ sessionId: lead })
            .find((event) => event.id === low)?.deliveryState,
        ).toBe('unread');
        await server.close();
        current = openRuntime();
        observer = observeRuntime(current.runtime);
        server = createDaemonServer({
          runtime: observer.runtime,
          socketPath: socket,
        });
        await server.listen();
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toHaveLength(3);
        expect(
          await deliver(host.name, workspace, 'lead', host.interruptEvent),
        ).not.toContain('high-settled');
        const recap = await deliver(
          host.name,
          workspace,
          'lead',
          'SessionStart',
          'start',
        );
        expect(recap).toContain('high-settled');
        expect(recap).toContain('normal');
        expect(recap).toContain('low');
        expect(
          current.runtime
            .listEvents({ sessionId: lead })
            .find((event) => event.id === low)?.deliveryState,
        ).toBe('claimed');
        // 006 §11.5: surfacing is never acknowledgement; explicit ack survives restart.
        await acknowledgeDisplayed(workspace, recap);
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toEqual([]);
        // 002 §9.1.1 holds the normal reminder while new high work settles.
        // One millisecond before the 15-second boundary remains ineligible.
        const observationTime = new Date(
          Math.floor(Date.now() / 1_000) * 1_000 + 999,
        );
        decisionNow = new Date(observationTime.getTime() + 14_999);
        const unsettled = insert('high', 'high-unsettled', 14_999);
        const heldNormal = insert('normal', 'normal-held', 0);
        expect(
          await deliver(host.name, workspace, 'lead', host.interruptEvent),
        ).toBe('');
        expect(current.runtime.listEvents({ sessionId: lead })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: unsettled, deliveryState: 'unread' }),
            expect.objectContaining({
              id: heldNormal,
              deliveryState: 'unread',
            }),
          ]),
        );
        await server.close();
        current = openRuntime();
        observer = observeRuntime(current.runtime);
        server = createDaemonServer({
          runtime: observer.runtime,
          socketPath: socket,
        });
        await server.listen();
        expect(
          current.runtime.listEvents({ sessionId: lead, unreadOnly: true }),
        ).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: unsettled }),
            expect.objectContaining({ id: heldNormal }),
          ]),
        );
        decisionNow = new Date(observationTime.getTime() + 15_000);
        const retained = await deliver(
          host.name,
          workspace,
          'lead',
          host.interruptEvent,
        );
        expect(retained).toContain('high-unsettled');
        expect(retained).toContain('Monitored changes are pending.');
        expect(current.runtime.listEvents({ sessionId: lead })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: unsettled,
              deliveryState: 'claimed',
            }),
            expect.objectContaining({
              id: heldNormal,
              deliveryState: 'claimed',
            }),
          ]),
        );
        expect(current.runtime.listEvents({ sessionId: lead })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: high,
              deliveryState: 'acknowledged',
            }),
            expect.objectContaining({
              id: normal,
              deliveryState: 'acknowledged',
            }),
            expect.objectContaining({ id: low, deliveryState: 'acknowledged' }),
          ]),
        );
        // 002 §9.3: idle coalesces low work without promoting it to an interruption.
        const idleA = insert('low', 'idle-a', 0);
        const idleB = insert('low', 'idle-b', 0);
        const idle = current.runtime.claimDelivery(lead, 'turn-idle');
        expect(idle).toMatchObject({ urgency: 'low', events: [] });
        expect(current.runtime.listEvents({ sessionId: lead })).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: idleA, deliveryState: 'claimed' }),
            expect.objectContaining({ id: idleB, deliveryState: 'claimed' }),
          ]),
        );
        expect(current.runtime.claimDelivery(lead, 'turn-idle')).toBeNull();
        const idleFresh = insert('low', 'idle-fresh', 0);
        expect(current.runtime.claimDelivery(lead, 'turn-idle')).toMatchObject({
          urgency: 'low',
          events: [],
        });
        expect(
          current.runtime
            .listEvents({ sessionId: lead })
            .find((event) => event.id === idleFresh)?.deliveryState,
        ).toBe('claimed');
        await deliver(host.name, workspace, 'lead', 'SessionEnd', 'end');
        expect(
          current.runtime.listSessions().find((session) => session.id === lead)
            ?.status,
        ).toBe('dormant');
      } finally {
        fixtureRuntimes.delete(workspace);
        await server.close();
        for (const connection of connections) connection.close();
        rmSync(workspace, { recursive: true, force: true });
      }
    }, 30_000);
  },
);
