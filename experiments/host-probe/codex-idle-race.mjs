/** Observe idle delivery races on two connections to a single Codex app server. */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, rmdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { redactId } from './codex-live.mjs';

const expectedVersion = '0.172.0';
const rpcTimeoutMs = 10_000;
const turnTimeoutMs = 60_000;
const methods = new Set(['thread/read', 'thread/inject_items', 'turn/start']);
const schedules = ['delivery-reply', 'delivery-sent', 'user-sent', 'user-reply', 'active-seen'];
const statuses = new Set(['idle', 'active', 'notLoaded', 'systemError', 'inProgress', 'completed', 'interrupted', 'failed']);

/** Both connections share only the authority established by successful thread/start replies. */
export function createRaceClients(userRpc, deliveryRpc) {
  const created = new Set();
  const bind = rpc => async (method, params, label) => {
    const threadId = params?.threadId;
    if (!methods.has(method) || !created.has(threadId)) {
      throw new Error('Race requests require a permitted method and a probe-created thread');
    }
    return rpc(method, { ...params, threadId }, label);
  };
  return {
    async startThread(params) {
      const id = (await userRpc('thread/start', params, 'create'))?.thread?.id;
      if (typeof id !== 'string' || !id || created.has(id)) throw new Error('Invalid new thread identity');
      created.add(id);
      return id;
    },
    user: bind(userRpc),
    delivery: bind(deliveryRpc),
  };
}

/** Keep item provenance and marker presence without retaining the item's content. */
export function markerSightings(item, markers) {
  let role, text;
  if (item?.type === 'agentMessage') {
    role = 'assistant';
    text = item.text;
  } else if (item?.type === 'userMessage' || item?.type === 'message') {
    role = item.type === 'userMessage' ? 'user' : item.role;
    text = Array.isArray(item.content) ? item.content.map(part => part?.text ?? '').join('\n') : '';
  }
  if (!['user', 'assistant'].includes(role) || typeof text !== 'string') return [];
  return Object.entries(markers).filter(([, marker]) => text.includes(marker)).map(([marker]) => ({ marker, role }));
}

/** Preserve only RPC correlation, identity, state, and numeric error codes. */
function responseReceipt(message, call) {
  if (message.error) {
    return { outcome: 'error', code: Number.isInteger(message.error.code) ? message.error.code : null };
  }
  const result = message.result;
  const turnId = result?.turn?.id;
  const threadId = result?.thread?.id;
  const status = result?.turn?.status ?? result?.thread?.status?.type;
  return {
    outcome: Object.hasOwn(message, 'result') ? 'success' : 'malformed',
    threadId: redactIdentity(threadId ?? call.threadId),
    turnId: redactIdentity(turnId),
    status: statuses.has(status) ? status : undefined,
  };
}

/** Stable pseudonyms permit comparisons across clients without disclosing identities. */
function redactIdentity(value) {
  return typeof value === 'string' && value ? redactId(value) : undefined;
}

/** Only lifecycle events and marked items on the current owned thread become evidence. */
function notificationReceipt(message, trial) {
  const id = trial?.threadId;
  const params = message.params;
  if (typeof id !== 'string' || !id || params?.threadId !== id || Object.hasOwn(message, 'id')) return;
  const threadId = redactId(id);
  const turnId = redactIdentity(params.turnId ?? params.turn?.id);
  const { method } = message;
  if (['rawResponseItem/completed', 'item/started', 'item/completed'].includes(method)) {
    const sightings = markerSightings(params.item, trial.markers);
    if (sightings.length) return { method, threadId, turnId, sightings };
  }
  if (['thread/status/changed', 'turn/started', 'turn/completed'].includes(method)) {
    const status = params.status?.type ?? params.turn?.status;
    return { method, threadId, turnId, status: statuses.has(status) ? status : 'other' };
  }
}

/** A malformed notification contributes a redacted trace event and leaves later frames observable. */
export function recordTrialNotification(message, trial, record) {
  try {
    const receipt = notificationReceipt(message, trial);
    if (receipt) record({ event: 'notification', ...receipt });
  } catch {
    record({ event: 'notification-error' });
  }
}

/** One connection owns its request IDs. The caller supplies the shared observation clock. */
function connect(WebSocket, socketPath, record, note) {
  const ws = new WebSocket(`ws+unix://${socketPath}:/`, { handshakeTimeout: rpcTimeoutMs, maxPayload: 8 * 1024 * 1024 });
  const pending = new Map();
  let serial = 0, closed = false;
  const fail = () => {
    closed = true;
    for (const call of pending.values()) call.reject(new Error('Probe connection failed'));
    pending.clear();
  };
  const opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', () => reject(new Error('Probe socket could not open')));
  });
  ws.on('close', fail);
  ws.on('error', fail);
  ws.on('message', data => {
    let message;
    try { message = JSON.parse(data.toString()); } catch { ws.terminate(); return; }
    if (message?.method) return note(message);
    const call = pending.get(message?.id);
    if (!call) return;
    const receipt = responseReceipt(message, call);
    record({ event: 'reply', id: message.id, method: call.method, label: call.label, ...receipt });
    if (receipt.outcome === 'success') call.resolve(message.result);
    else if (receipt.outcome === 'error') call.resolve(undefined);
    else call.reject(new Error('Malformed probe RPC response'));
  });
  return {
    async initialize() {
      await opened;
      const result = await this.rpc('initialize', { clientInfo: { name: 'host_probe', version: '1' }, capabilities: { experimentalApi: true } }, 'initialize');
      if (!result) throw new Error('Probe initialization rejected');
      ws.send(JSON.stringify({ method: 'initialized' }));
      return result;
    },
    rpc(method, params, label) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(new Error('Probe connection closed'));
        const id = ++serial;
        const settle = (callback, value) => {
          clearTimeout(timer);
          pending.delete(id);
          callback(value);
        };
        const timer = setTimeout(() => {
          record({ event: 'rpc-timeout', id, method, label });
          settle(reject, new Error('Probe RPC deadline exceeded'));
        }, rpcTimeoutMs);
        pending.set(id, { resolve: value => settle(resolve, value), reject: error => settle(reject, error), method, label, threadId: params.threadId });
        record({ event: 'send', id, method, label, threadId: redactIdentity(params.threadId) });
        ws.send(JSON.stringify({ id, method, params }), error => { if (error) fail(); });
      });
    },
    close() { ws.terminate(); },
  };
}

/** A missing lifecycle observation has a bounded, explicit inconclusive outcome. */
async function waitFor(trace, predicate, timeoutMs) {
  const deadline = performance.now() + timeoutMs;
  do {
    const match = trace.find(predicate);
    if (match) return match;
    await delay(5);
  } while (performance.now() < deadline);
}

/** Two outstanding writes race for queue entry. Other arms place known barriers before delivery. */
async function race(trial, clients, workspace) {
  const { trace, markers, schedule, method } = trial;
  const threadId = await clients.startThread({ cwd: workspace, approvalPolicy: 'never', sandbox: 'read-only', experimentalRawEvents: true });
  trial.threadId = threadId;
  const snapshot = await clients.delivery('thread/read', { threadId, includeTurns: false }, 'idle-snapshot');
  if (snapshot?.thread?.id !== threadId || snapshot.thread.status?.type !== 'idle') return 'idle-snapshot-unavailable';
  const input = text => [{ type: 'text', text }];
  const user = () => clients.user('turn/start', {
    threadId,
    turnTrigger: 'user',
    input: input(`Start with ${markers.user}. Then write eighty lines saying probe. Use no tools. If a later message supplies a delivery marker, copy it before ending.`),
  }, 'user');
  const delivery = () => {
    const text = `Copy this delivery marker in your answer: ${markers.delivery}. Use no tools.`;
    const payload = method === 'turn/start'
      ? { input: input(text) }
      : { items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }] };
    // These deliberately false, undeclared fields test for accidental acceptance as a guard.
    const canary = schedule === 'false-precondition' ? { expectedStatus: 'idle', expectedTurnId: `missing-${markers.delivery}` } : {};
    return clients.delivery(method, { threadId, ...payload, ...canary }, 'delivery');
  };
  const active = event => event.client === 'delivery' && event.method === 'thread/status/changed' && event.status === 'active';
  const completed = id => event => event.client === 'user' && event.method === 'turn/completed' && event.turnId === id;
  let userReply, deliveryReply;
  switch (schedule) {
    case 'delivery-reply':
      deliveryReply = await delivery();
      userReply = await user();
      break;
    case 'delivery-sent':
      [deliveryReply, userReply] = await Promise.all([delivery(), user()]);
      break;
    case 'user-sent':
      [userReply, deliveryReply] = await Promise.all([user(), delivery()]);
      break;
    case 'user-reply':
      userReply = await user();
      deliveryReply = await delivery();
      break;
    case 'active-seen':
    case 'false-precondition':
      userReply = await user();
      if (!userReply?.turn?.id || !(await waitFor(trace, active, rpcTimeoutMs))) return 'active-barrier-unavailable';
      if (trace.some(completed(redactId(userReply.turn.id)))) return 'active-barrier-expired';
      deliveryReply = await delivery();
      break;
  }

  // Use the creator's subscribed stream for terminal events and marker attribution.
  const userTurnId = redactIdentity(userReply?.turn?.id);
  const deliveryTurnId = redactIdentity(deliveryReply?.turn?.id);
  const turnIds = [...new Set([userTurnId, deliveryTurnId].filter(Boolean))];
  const terminal = await Promise.all(turnIds.map(id => waitFor(trace, completed(id), turnTimeoutMs)));
  if (terminal.some(event => !event)) return 'turn-completion-unobserved';
  if (!userTurnId || !terminal.some(event => event.turnId === userTurnId && event.status === 'completed')) return 'user-turn-unsuccessful';

  // A follow-up can distinguish later visibility from a same-turn assistant echo.
  const echoed = event => event.turnId === userTurnId && event.sightings?.some(sighting => sighting.marker === 'delivery' && sighting.role === 'assistant');
  if (method === 'thread/inject_items' && deliveryReply && !trace.some(echoed)) {
    const reply = await clients.user('turn/start', { threadId, input: input('Copy the latest delivery marker if you can see it. Use no tools.') }, 'follow-up');
    const id = redactIdentity(reply?.turn?.id);
    if (!id || !(await waitFor(trace, completed(id), turnTimeoutMs))) return 'follow-up-unobserved';
  }
  return 'observed';
}

/** Accept a filename within the results directory, including dotted host versions. */
export function isRaceOutputName(name) {
  return typeof name === 'string' && /^codex-idle-race(?:-[\w.]+)*\.json$/.exec(name)?.[0] === name;
}

/** Resolve the standalone package's installation without searching ancestor node_modules. */
export function loadProbeWebSocket(packageUrl = new URL('./package.json', import.meta.url)) {
  try {
    return createRequire(packageUrl)('./node_modules/ws');
  } catch (error) {
    throw new Error('Could not load the host-probe ws dependency. Run npm ci in experiments/host-probe.', { cause: error });
  }
}

/** Use the same identity redaction for finished trials and a trial interrupted by a crash. */
function trialReceipt({ threadId, ...receipt }) {
  return { ...receipt, threadId: redactIdentity(threadId) };
}

/** Persist the final observation or synchronously preserve partial evidence before a fatal exit. */
export async function runWithCrashArtifact(outputPath, artifact, run, getActiveTrial = () => undefined) {
  const fd = openSync(outputPath, 'wx');
  artifact.complete = false;
  const write = () => {
    try { writeFileSync(fd, `${JSON.stringify(artifact, null, 2)}\n`); }
    finally { closeSync(fd); }
  };
  const crash = fatal => {
    try {
      artifact.complete = false;
      artifact.fatal = fatal;
      const active = getActiveTrial();
      if (active) artifact.trials.push(trialReceipt({ ...active, outcome: 'probe-error' }));
      write();
      process.stderr.write(`Codex idle race probe stopped on ${fatal}.\n`);
    } finally {
      process.exit(1);
    }
  };
  const uncaught = () => crash('uncaughtException');
  const unhandled = () => crash('unhandledRejection');
  process.once('uncaughtException', uncaught);
  process.once('unhandledRejection', unhandled);
  try {
    await run();
    artifact.complete = true;
  } finally {
    try { write(); }
    finally {
      process.off('uncaughtException', uncaught);
      process.off('unhandledRejection', unhandled);
    }
  }
}

/** The artifact carries observations even if a later trial or the connection fails. */
async function main(socketPath, output, count = '4') {
  const repetitions = Number(count);
  if (!isAbsolute(socketPath ?? '') || !isRaceOutputName(output) || !Number.isInteger(repetitions) || repetitions < 1 || repetitions > 20) {
    throw new Error('Usage: node codex-idle-race.mjs ABSOLUTE_SOCKET codex-idle-race-NAME.json [REPETITIONS_PER_ARM]');
  }
  const outputPath = fileURLToPath(new URL(`./results/${output}`, import.meta.url));
  const artifact = { expectedVersion, repetitions, trials: [] };
  const epoch = performance.now();
  let sequence = 0, trial, workspace;
  const connections = [];
  const makeConnection = (WebSocket, client) => {
    const record = event => {
      if (trial) trial.trace.push({ seq: ++sequence, elapsedMs: performance.now() - epoch, client, ...event });
    };
    const connection = connect(WebSocket, socketPath, record, message => recordTrialNotification(message, trial, record));
    connections.push(connection);
    return connection;
  };
  await runWithCrashArtifact(outputPath, artifact, async () => {
    const WebSocket = loadProbeWebSocket();
    try {
      const user = makeConnection(WebSocket, 'user');
      const delivery = makeConnection(WebSocket, 'delivery');
      const initialized = await Promise.all([user.initialize(), delivery.initialize()]);
      artifact.reportedVersions = initialized.map(result => /\/([\d]+\.[\d]+\.[\d]+(?:[-+][\w.-]+)?)(?:\s|$)/.exec(result.userAgent)?.[1] ?? null);
      if (artifact.reportedVersions.some(version => version !== expectedVersion)) throw new Error('Probe is pinned to Codex 0.172.0');
      workspace = mkdtempSync(join(tmpdir(), 'codex-idle-race-'));
      const clients = createRaceClients(user.rpc, delivery.rpc);
      for (const method of ['thread/inject_items', 'turn/start']) {
        const runTrial = async (schedule, repetition) => {
          const nonce = randomBytes(8).toString('hex');
          trial = { method, schedule, repetition, markers: { user: `USER_${nonce}`, delivery: `DELIVERY_${nonce}` }, trace: [] };
          try {
            trial.outcome = await race(trial, clients, workspace);
          } catch (error) {
            trial.outcome = 'probe-error';
            throw error;
          } finally {
            artifact.trials.push(trialReceipt(trial));
            trial = undefined;
          }
        };
        for (let repetition = 1; repetition <= repetitions; repetition++) {
          for (const schedule of schedules) await runTrial(schedule, repetition);
        }
        await runTrial('false-precondition', 1);
      }
    } finally {
      for (const connection of connections) connection.close();
      if (workspace) {
        try { rmdirSync(workspace); } catch { /* Retain the workspace if another process populated it. */ }
      }
    }
  }, () => trial);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(...process.argv.slice(2)); }
  catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
