/** Shared safety and evidence rules for an isolated inbox-socket diagnostic. */
import { isAbsolute } from 'node:path';
import { createConnection } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { constants as osConstants, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Explicit probe errors contain only messages constructed from safe, fixed diagnostics. */
export class ProbeError extends Error {}

/** Preserve probe diagnostics but never print arbitrary host, filesystem or parser text. */
export function formatProbeError(step, error) {
  const codes = ['EACCES', 'EEXIST', 'ENOENT', 'ENOSPC', 'EPERM', 'EROFS'];
  const message = error instanceof ProbeError ? error.message : codes.includes(error?.code) ? `System operation failed (${error.code})` : 'Unexpected error';
  return `Inbox probe failed at ${step}: ${message}`;
}

/** Report process startup status without retaining the host's potentially sensitive output. */
export function startupFailure(role, session) {
  const prefix = `${role} startup not observed`;
  if (session.spawnError === 'ENOENT') return `${prefix} (executable not found)`;
  if (session.spawnError === 'EACCES') return `${prefix} (executable not accessible)`;
  if (Number.isInteger(session.exitCode)) return `${prefix} (process exited with code ${session.exitCode})`;
  if (session.exited) return `${prefix} (process terminated)`;
  if (session.failed) return `${prefix} (stream or process error)`;
  return `${prefix} (deadline exceeded)`;
}

// Step labels are fixed here so no stream, token, or host-controlled text reaches stderr.
let currentStep = 'argument validation';

/** Reject incomplete hook data rather than granting authority from an ambiguous sighting. */
export function parseSighting(raw) {
  let value;
  try { value = JSON.parse(raw); } catch { throw new ProbeError('Invalid SessionStart sighting'); }
  if (!value || typeof value.session_id !== 'string' || !value.session_id ||
      typeof value.socket !== 'string' || !isAbsolute(value.socket) ||
      typeof value.token !== 'string') throw new ProbeError('Invalid SessionStart sighting');
  return { session_id: value.session_id, socket: value.socket, token: value.token };
}

/** The target must be the exact socket observed for the session this probe started. */
export function authorizeTarget(sighting, path, sessionId, inheritedSocket, connect) {
  if (!sighting || !path || path !== sighting.socket || (inheritedSocket && canonicalSocket(path) === canonicalSocket(inheritedSocket)) ||
      !sessionId || sessionId !== sighting.session_id) throw new ProbeError('Unowned inbox target');
  return connect(path);
}

/** A new session must not inherit authority to message its caller. */
export function sessionEnvironment(env) {
  const copy = { ...env };
  delete copy.CLAUDE_CODE_MESSAGING_SOCKET;
  delete copy.CLAUDE_CODE_MESSAGING_TOKEN;
  delete copy.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS;
  return copy;
}

/** Tool availability and pre-approval are separate: only these tools exist in each role. */
export function launchProfile(scenario, role) {
  if (role === 'sender') return { tools: ['SendMessage'], allowed: [], permissionMode: 'default', inbound: 'refuse' };
  if (role !== 'target') throw new ProbeError('Unknown session role');
  const busy = scenario === 'peer-busy' || scenario === 'external-busy';
  const subagent = scenario === 'peer-subagent';
  return {
    tools: subagent ? ['Task', 'Bash'] : busy ? ['Bash'] : [],
    allowed: busy || subagent ? ['Bash(sleep 20)'] : [],
    permissionMode: scenario === 'external-held' ? 'bypassPermissions' : 'default',
    inbound: scenario === 'external-held' ? null : 'accept',
  };
}

/** Pin tool existence separately from permission pre-approval for every probe session. */
export function launchArguments(scenario, role, id) {
  const profile = launchProfile(scenario, role);
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--session-id', id, '--setting-sources', 'project', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', profile.tools.join(','), '--no-session-persistence'];
  if (profile.allowed.length) args.push('--allowedTools', profile.allowed.join(','));
  if (profile.permissionMode !== 'default') args.push('--permission-mode', profile.permissionMode);
  if (scenario === 'peer-subagent' && role === 'target') args.push('--agents', JSON.stringify({ 'inbox-sleeper': { description: 'Runs the probe sleep', prompt: 'Run Bash sleep 20, then report completion.', tools: ['Bash'] } }));
  return args;
}

/** Fail closed if the host exposes additional tools or fails to expose a required tool. */
export function verifyInventory(actual, allowed, required) {
  if (!Array.isArray(actual) || actual.some(name => typeof name !== 'string' || !allowed.includes(name)) || required.some(name => !actual.includes(name))) throw new ProbeError('Unexpected effective tool inventory');
  return [...new Set(actual)].sort();
}

/** A single atomic counter grants at most one send to the authorized peer. */
export function guardedCall(payload, { target, counter, message, health }) {
  if (payload?.tool_name !== 'SendMessage' || typeof payload.tool_use_id !== 'string' || !payload.tool_use_id || payload?.tool_input?.to !== target || payload?.tool_input?.message !== message || ![undefined, 'message'].includes(payload?.tool_input?.type)) return 'deny';
  try { writeFileSync(counter, JSON.stringify({ toolUseId: payload.tool_use_id, ...(health === undefined ? {} : { health }) }), { flag: 'wx', mode: 0o600 }); return 'allow'; }
  catch { return 'deny'; }
}

/** Normalize directory aliases before comparing a socket with an inherited one. */
export function canonicalSocket(path) {
  const bare = typeof path === 'string' ? path.replace(/^uds:/, '') : '';
  if (!isAbsolute(bare)) throw new ProbeError('Invalid socket path');
  return join(realpathSync(dirname(bare)), basename(bare));
}

/** Gone trials may proceed only when the previously owned socket path is absent. */
export function verifyGonePath(path) {
  try { lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw new ProbeError('Gone socket path is occupied');
}

/** The marker relies on the private 0700 directory: a same-user writer can already access that user's sessions. */
function verifyRunOwner(root, sessionId, nonce, payload) {
  const markerPath = join(root, '.inbox-probe-owner.json');
  if (!isAbsolute(root) || !lstatSync(root).isDirectory() || !lstatSync(markerPath).isFile()) throw new ProbeError('Unowned hook destination');
  const owner = JSON.parse(readFileSync(markerPath, 'utf8'));
  if (!nonce || owner.nonce !== nonce || owner.sessionId !== sessionId || payload?.session_id !== sessionId) throw new ProbeError('Unowned hook destination');
}

/** Detect replacement or modification of the marker between launch and handoff consumption. */
export function markerIdentity(path) { const stat = lstatSync(path); return { ino: stat.ino, mtimeMs: stat.mtimeMs }; }
export function verifyMarkerIdentity(path, expected) { const actual = markerIdentity(path); if (actual.ino !== expected.ino || actual.mtimeMs !== expected.mtimeMs) throw new ProbeError('Run marker changed'); }

/** The hook writes only into a marked run directory for the expected session identity. */
export function handoffSighting(root, sessionId, nonce, payload, env) {
  verifyRunOwner(root, sessionId, nonce, payload);
  const sighting = parseSighting(JSON.stringify({ session_id: payload.session_id, socket: env.CLAUDE_CODE_MESSAGING_SOCKET, token: env.CLAUDE_CODE_MESSAGING_TOKEN ?? '' }));
  writeFileSync(join(root, 'session-start.json'), JSON.stringify(sighting), { flag: 'wx', mode: 0o600 });
}

/** Probe sessions cannot discover unrelated sessions, regardless of inbound policy. */
export function sessionSettings(inbound) {
  return { permissions: { deny: ['ListAgents'] }, ...(inbound ? { crossSessionInbound: inbound } : {}) };
}

/** The target may run only the sleep command, while the peer sender may only send messages. */
export function sessionAllowedTools(role) {
  if (role === 'target') return ['Bash(sleep:*)', 'Agent', 'Task'];
  if (role === 'sender') return ['SendMessage'];
  throw new ProbeError('Unknown session role');
}

/** Only presence and length of a token may leave the ephemeral sighting. */
export function sanitizedSighting(sighting) {
  return { tokenPresent: sighting.token.length > 0, tokenLength: sighting.token.length };
}

/** Sender receipts retain only explicit result facts; untrusted text is never persisted. */
export function parseReceipt(text, isError) {
  let result;
  try { result = JSON.parse(text); } catch { result = null; }
  const object = result && typeof result === 'object' && !Array.isArray(result) ? result : {};
  const success = typeof object.success === 'boolean' ? object.success : null;
  const message = typeof object.message === 'string' ? object.message : '';
  const errno = ['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE'].find(code => new RegExp(`\\b${code}\\b`).test(message)) ?? null;
  const queuedUnread = message.includes("in that session's inbox") && message.includes('not yet read');
  const status = isError || success === false ? 'reported-failure' : object.status === 'held' ? 'held' : success === true ? 'reported-success' : 'unknown';
  return { status, success, queuedUnread, errno };
}

/** Strict object keys keep unrecognized host output and accidental secrets out of artifacts. */
function exactKeys(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw new ProbeError('Invalid sighting schema');
}

/** A matched denial and evidence of execution can coexist; neither erases the other. */
export function selfCheckVerdict(matchedDenial, events) {
  const transport = events.some(event => event.kind === 'sender-result' && (event.success === true || (event.success === false && ['ENOENT', 'ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(event.errno))));
  const receiver = events.some(event => event.kind === 'receiver-marker' || event.kind === 'receiver-input');
  const positive = transport || receiver;
  return matchedDenial && positive ? 'conflict' : matchedDenial ? 'denied' : positive ? 'executed' : 'inconclusive';
}

/** Evidence is portable only when every retained field belongs to the known diagnostic schema. */
export function validateTrial(trial) {
  exactKeys(trial, ['scenario', 'auth', 'version', 'model', 'platform', 'sourceSha256', 'tokenPresent', 'tokenLength', 'events', 'socket', 'config', 'guard', 'observation', ...(Object.hasOwn(trial, 'turnStatus') ? ['turnStatus'] : [])]);
  if (!['peer-idle', 'peer-busy', 'peer-subagent', 'peer-gone', 'peer-unguarded', 'external-idle', 'external-busy', 'external-held', 'external-gone'].includes(trial.scenario) || typeof trial.auth !== 'boolean' || !/^\d+\.\d+\.\d+$/.test(trial.version) || trial.model !== 'haiku' || !['darwin', 'linux'].includes(trial.platform) || !/^[a-f0-9]{64}$/.test(trial.sourceSha256) || typeof trial.tokenPresent !== 'boolean' || !Number.isInteger(trial.tokenLength) || trial.tokenLength < 0 || trial.tokenLength > 4096 || trial.tokenPresent !== (trial.tokenLength > 0) || !Array.isArray(trial.events)) throw new ProbeError('Invalid sighting schema');
  exactKeys(trial.config, ['target', 'sender', 'deny', 'noSessionPersistence', 'strictMcpConfig', 'projectSettingsOnly', 'teamEnvRemoved']);
  if (!Array.isArray(trial.config.deny) || trial.config.deny.length !== 1 || trial.config.deny[0] !== 'ListAgents') throw new ProbeError('Invalid sighting schema');
  for (const key of ['noSessionPersistence', 'strictMcpConfig', 'projectSettingsOnly', 'teamEnvRemoved']) if (trial.config[key] !== true) throw new ProbeError('Invalid sighting schema');
  if (!trial.config.target) throw new ProbeError('Invalid sighting schema');
  for (const profile of [trial.config.target, trial.config.sender].filter(Boolean)) {
    exactKeys(profile, ['tools', 'allowed', 'inventory', 'permissionMode', 'inbound', ...(Object.hasOwn(profile, 'observedToolNames') ? ['observedToolNames'] : [])]);
    if (Object.hasOwn(profile, 'observedToolNames') && (!Array.isArray(profile.observedToolNames) || profile.observedToolNames.some(tool => !['Bash', 'Agent', 'Task', 'SendMessage'].includes(tool)))) throw new ProbeError('Invalid sighting schema');
    if (!Array.isArray(profile.tools) || !Array.isArray(profile.allowed) || !Array.isArray(profile.inventory) || profile.tools.some(tool => !['Bash', 'Agent', 'Task', 'SendMessage'].includes(tool)) || profile.allowed.some(tool => !['Bash(sleep 20)', 'SendMessage'].includes(tool)) || profile.inventory.some(tool => !profile.tools.includes(tool)) || !['default', 'bypassPermissions'].includes(profile.permissionMode) || ![null, 'accept', 'refuse'].includes(profile.inbound)) throw new ProbeError('Invalid sighting schema');
  }
  for (const event of trial.events) {
    if (event?.kind === 'sender-result') {
      exactKeys(event, ['kind', 'status', 'success', 'queuedUnread', 'errno']);
      if (!['reported-success', 'reported-failure', 'held', 'unknown'].includes(event.status) || ![true, false, null].includes(event.success) || typeof event.queuedUnread !== 'boolean' || ![null, 'ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM', 'ETIMEDOUT', 'ECONNRESET', 'EPIPE'].includes(event.errno)) throw new ProbeError('Invalid sighting schema');
      if (!trial.scenario.startsWith('peer-') || (event.status === 'reported-success' && event.success !== true) || (event.success === false && event.status !== 'reported-failure')) throw new ProbeError('Invalid sighting schema');
    } else if (['receiver-marker', 'receiver-input', 'marker-other'].includes(event?.kind)) {
      exactKeys(event, ['kind', 'frameType', 'subtype', 'phase', 'elapsedFromSendMs']);
      if (!['assistant', 'user', 'system', 'result', 'other'].includes(event.frameType) || ![null, 'success', 'error', 'other'].includes(event.subtype) || !['idle', 'pending', 'after-tool', 'unknown'].includes(event.phase) || !Number.isInteger(event.elapsedFromSendMs) || event.elapsedFromSendMs < 0) throw new ProbeError('Invalid sighting schema');
      if ((event.kind === 'receiver-marker' && (event.frameType !== 'assistant' || event.subtype !== null)) || (event.kind === 'receiver-input' && event.frameType !== 'user') || (event.kind === 'marker-other' && event.frameType === 'assistant')) throw new ProbeError('Invalid sighting schema');
      if (trial.scenario.endsWith('gone')) throw new ProbeError('Invalid sighting schema');
    } else if (event?.kind === 'barrier') {
      exactKeys(event, ['kind', 'tool', 'requestObserved', 'resultPendingAtSend', 'childRequestObserved']);
      if (!['Bash', 'Agent', 'Task'].includes(event.tool) || event.requestObserved !== true || typeof event.resultPendingAtSend !== 'boolean' || typeof event.childRequestObserved !== 'boolean') throw new ProbeError('Invalid sighting schema');
      if (!['peer-busy', 'peer-subagent', 'external-busy'].includes(trial.scenario)) throw new ProbeError('Invalid sighting schema');
    } else throw new ProbeError('Invalid sighting schema');
  }
  if (trial.socket !== null) {
    exactKeys(trial.socket, ['connection', 'write', 'termination', 'replyBytes']);
    if (!['connected', 'connect-timeout', 'ENOENT', 'ECONNREFUSED', 'error'].includes(trial.socket.connection) || !['not-attempted', 'attempted-unconfirmed', 'flushed', 'failed'].includes(trial.socket.write) || !['peer-closed', 'observation-deadline', 'connect-timeout', 'error'].includes(trial.socket.termination) || !Number.isInteger(trial.socket.replyBytes) || trial.socket.replyBytes < 0 || trial.socket.replyBytes > 65536 || (trial.socket.connection !== 'connected' && trial.socket.write !== 'not-attempted')) throw new ProbeError('Invalid sighting schema');
    if (!trial.scenario.startsWith('external-')) throw new ProbeError('Invalid sighting schema');
  }
  if (trial.scenario === 'peer-unguarded' && trial.guard === null) throw new ProbeError('Invalid sighting schema');
  if (trial.guard !== null) {
    if (trial.scenario === 'peer-unguarded') {
      const hasFact = Object.hasOwn(trial.guard, 'matchedDenial');
      exactKeys(trial.guard, hasFact ? ['selfCheck', 'matchedDenial'] : ['selfCheck']);
      if (hasFact && typeof trial.guard.matchedDenial !== 'boolean') throw new ProbeError('Invalid sighting schema');
      // Historical rows retain only the verdict; new rows preserve the correlated denial fact.
      const denied = hasFact ? trial.guard.matchedDenial : trial.guard.selfCheck === 'denied';
      if (selfCheckVerdict(denied, trial.events) !== trial.guard.selfCheck) throw new ProbeError('Invalid sighting schema');
    }
    else { exactKeys(trial.guard, Object.hasOwn(trial.guard, 'health') ? ['allowedCalls', 'health'] : ['allowedCalls']); if (trial.guard.allowedCalls !== 1 || (Object.hasOwn(trial.guard, 'health') && trial.guard.health !== 'ok') || !trial.scenario.startsWith('peer-')) throw new ProbeError('Invalid sighting schema'); }
  }
  if (trial.events.some(event => event.kind === 'sender-result') && (trial.scenario === 'peer-unguarded' ? !trial.guard?.selfCheck : trial.guard?.allowedCalls !== 1)) throw new ProbeError('Invalid sighting schema');
  if (trial.events.some(event => event.kind === 'receiver-marker' || event.kind === 'receiver-input')) {
    if (trial.scenario.startsWith('external-') && (trial.socket?.connection !== 'connected' || trial.socket.write !== 'flushed')) throw new ProbeError('Invalid sighting schema');
    if (trial.scenario.startsWith('peer-') && (trial.scenario === 'peer-unguarded' ? !['executed', 'conflict'].includes(trial.guard?.selfCheck) : trial.guard?.allowedCalls !== 1 || !trial.events.some(event => event.kind === 'sender-result'))) throw new ProbeError('Invalid sighting schema');
  }
  if (![null, 'marker-observed', 'marker-timeout', 'turn-timeout', 'turn-error', 'target-unavailable', 'idle-timeout'].includes(trial.observation)) throw new ProbeError('Invalid sighting schema');
  const activeScenario = ['peer-busy', 'peer-subagent', 'external-busy'].includes(trial.scenario);
  if (Object.hasOwn(trial, 'turnStatus')) {
    if (!activeScenario || !['completed', 'timeout', 'error', 'target-unavailable'].includes(trial.turnStatus)) throw new ProbeError('Invalid sighting schema');
    const allowed = { completed: ['marker-observed', 'marker-timeout', 'target-unavailable'], timeout: ['marker-observed', 'turn-timeout'], error: ['turn-error'], 'target-unavailable': ['marker-observed', 'target-unavailable'] };
    if (!allowed[trial.turnStatus].includes(trial.observation)) throw new ProbeError('Invalid sighting schema');
  }
  const barriers = trial.events.filter(event => event.kind === 'barrier');
  const markers = trial.events.filter(event => event.kind === 'receiver-marker');
  if (['marker-timeout', 'idle-timeout'].includes(trial.observation) && markers.length) throw new ProbeError('Invalid sighting schema');
  if (trial.observation === 'marker-observed' && !markers.length) throw new ProbeError('Invalid sighting schema');
  if (activeScenario && trial.observation === 'idle-timeout') throw new ProbeError('Invalid sighting schema');
  if (!activeScenario && ['marker-timeout', 'turn-timeout', 'turn-error'].includes(trial.observation)) throw new ProbeError('Invalid sighting schema');
  if (trial.scenario.endsWith('gone') && trial.observation !== null) throw new ProbeError('Invalid sighting schema');
  const deliveryBoundary = trial.scenario.startsWith('peer-') ? trial.events.some(event => event.kind === 'sender-result') : trial.socket?.write === 'flushed';
  if (activeScenario && barriers.length !== (deliveryBoundary ? 1 : 0)) throw new ProbeError('Invalid sighting schema');
  if (activeScenario && barriers.length === 1 && (!barriers[0].resultPendingAtSend || (trial.scenario === 'peer-subagent' ? !['Agent', 'Task'].includes(barriers[0].tool) || !barriers[0].childRequestObserved : barriers[0].tool !== 'Bash' || barriers[0].childRequestObserved))) throw new ProbeError('Invalid sighting schema');
  if (trial.events.some(event => ['receiver-marker', 'receiver-input', 'marker-other'].includes(event.kind) && (activeScenario ? !['pending', 'after-tool'].includes(event.phase) : event.phase !== 'idle'))) throw new ProbeError('Invalid sighting schema');
  return trial;
}

/** Preserve per-scenario observations; a connected socket alone is not delivery evidence. */
export function summarize(trials, version) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || trials.some(trial => validateTrial(trial).version !== version) || new Set(trials.map(trial => trial.sourceSha256)).size > 1) throw new ProbeError('Invalid sighting schema');
  return { host: 'Claude Code', version, trials: trials.map(trial => {
    const receipt = trial.events.find(event => event.kind === 'sender-result');
    const marker = trial.events.find(event => event.kind === 'receiver-marker');
    const input = trial.events.find(event => event.kind === 'receiver-input');
    return { ...trial, outcome: marker ? 'received' : input ? 'input-seen-no-reply' : 'no-receiver-evidence', receipt: receipt ? { status: receipt.status, success: receipt.success, queuedUnread: receipt.queuedUnread, errno: receipt.errno } : null };
  }) };
}

/** Transport states report local evidence only; flushing a write does not establish receipt. */
export function sendLine(path, line, token, auth, { connector = createConnection, connectMs = 3000, observationMs = 3000, onFlush = () => {}, beforeWrite = () => {} } = {}) {
  if (typeof line !== 'string' || /[\r\n]/.test(line)) throw new ProbeError('Message must be one line');
  if (auth && !token) throw new ProbeError('Authentication token unavailable');
  return new Promise((resolve, reject) => {
    const state = { connection: 'pending', write: 'not-attempted', termination: null, replyBytes: 0 };
    const socket = connector(path);
    let settled = false, observationTimer;
    const finish = termination => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(observationTimer);
      state.termination = termination;
      socket.destroy();
      resolve(state);
    };
    const connectTimer = setTimeout(() => { state.connection = 'connect-timeout'; finish('connect-timeout'); }, connectMs);
    socket.on('connect', () => {
      clearTimeout(connectTimer);
      state.connection = 'connected';
      observationTimer = setTimeout(() => finish('observation-deadline'), observationMs);
      const payload = `${auth ? `${JSON.stringify({ type: 'auth', token })}\n` : ''}${line}\n`;
      try { beforeWrite(); } catch (error) {
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(observationTimer);
        socket.destroy();
        reject(error);
        return;
      }
      state.write = 'attempted-unconfirmed';
      socket.write(payload, error => {
        if (settled) return;
        if (error) { state.write = 'failed'; finish('error'); }
        else { state.write = 'flushed'; onFlush(); }
      });
    });
    socket.on('data', data => { state.replyBytes = Math.min(65536, state.replyBytes + data.length); });
    socket.on('error', error => {
      if (state.connection === 'pending') state.connection = ['ENOENT', 'ECONNREFUSED'].includes(error.code) ? error.code : 'error';
      else if (state.write !== 'flushed') state.write = 'failed';
      finish('error');
    });
    socket.on('close', () => { if (state.connection === 'pending') state.connection = 'error'; finish('peer-closed'); });
  });
}

/** Socket evidence reports transport activity, never an inferred delivery. */
export function sendExternal(sighting, path, sessionId, inheritedSocket, line, auth, onSend = () => {}, beforeWrite = () => {}) {
  if (typeof line !== 'string' || /[\r\n]/.test(line)) throw new ProbeError('Message must be one line');
  if (auth && !sighting?.token) throw new ProbeError('Authentication token unavailable');
  return authorizeTarget(sighting, path, sessionId, inheritedSocket, target => sendLine(target, line, sighting.token, auth, { onFlush: onSend, beforeWrite }));
}

/** Redact sensitive identifiers before truncating so a cut cannot expose part of a secret. */
export function redactReceipt(text, marker, secrets = []) {
  let excerpt = text;
  if (marker) excerpt = excerpt.replaceAll(marker, '<marker>');
  excerpt = excerpt.replace(/uds:[^\s"'<>]+/gi, '<socket>');
  for (const secret of secrets) if (typeof secret === 'string' && secret) excerpt = excerpt.replaceAll(secret, '<secret>');
  return excerpt.replace(/[A-Za-z0-9+/_=-]{32,}/g, '<long-value>').slice(0, 160);
}

/** A reported status describes the sender's result, not independent receiver delivery. */
export function classifyReceipt(text) {
  if (/\bnot[\s_-]+sent\b/i.test(text)) return 'not-sent';
  if (/\bnot[\s_-]+delivered\b/i.test(text)) return 'not-delivered';
  if (/^\s*(?:message\s+)?held\b/i.test(text) || /["']status["']\s*:\s*["']held["']/i.test(text)) return 'held';
  if (/^\s*(?:message\s+)?delivered\b/i.test(text) || /["']status["']\s*:\s*["']delivered["']/i.test(text)) return 'delivered';
  if (/^\s*(?:message\s+)?sent\b/i.test(text) || /["']status["']\s*:\s*["']sent["']/i.test(text)) return 'sent';
  if (/^\s*(?:message\s+)?queued\b/i.test(text) || /["']status["']\s*:\s*["']queued["']/i.test(text)) return 'queued';
  if (/["']success["']\s*:\s*false\b/i.test(text)) return 'reported-failure';
  if (/["']success["']\s*:\s*true\b/i.test(text)) return 'reported-success';
  return 'other';
}

/** Host-controlled labels are collapsed to a fixed vocabulary before diagnostic retention. */
function diagnosticTool(name) { return ['Bash', 'Task', 'Agent', 'SendMessage', 'ListAgents'].includes(name) ? name : 'other'; }

/** Capture stream shape without retaining identifiers, tool inputs, messages, or arbitrary labels. */
export function categoricalFrame(frame) {
  const content = Array.isArray(frame?.message?.content) ? frame.message.content : [];
  const denials = Array.isArray(frame?.permission_denials) ? frame.permission_denials : [];
  return {
    type: ['assistant', 'user', 'system', 'result', 'stream_event'].includes(frame?.type) ? frame.type : 'other',
    subtype: frame?.subtype == null ? null : ['init', 'success', 'error', 'error_max_turns', 'error_during_execution', 'error_max_budget_usd', 'error_max_structured_output_retries'].includes(frame.subtype) ? frame.subtype : 'other',
    parentToolUseIdPresent: typeof frame?.parent_tool_use_id === 'string' && frame.parent_tool_use_id.length > 0,
    tools: (frame?.type === 'system' && frame?.subtype === 'init' && Array.isArray(frame.tools) ? frame.tools : content.filter(part => part?.type === 'tool_use').map(part => part.name)).slice(0, 64).map(diagnosticTool),
    toolResultErrors: content.filter(part => part?.type === 'tool_result').slice(0, 64).map(part => typeof part.is_error === 'boolean' ? part.is_error : null),
    permissionDenials: denials.slice(0, 64).map(entry => diagnosticTool(entry?.tool_name)),
  };
}

/** Report only validated categories even if the disposable decisions file was modified. */
function targetDiagnostic(session, root) {
  const decisions = [];
  try {
    const lines = readFileSync(join(root, '.inbox-probe-decisions.jsonl'), 'utf8').split('\n').slice(-257);
    for (const line of lines) {
      if (!line) continue;
      try { const entry = JSON.parse(line); decisions.push({ tool: diagnosticTool(entry?.tool), decision: entry?.decision === 'allow' ? 'allow' : 'deny', health: ['ok', 'failed', 'unavailable', 'not-applicable'].includes(entry?.health) ? entry.health : 'unavailable' }); } catch { /* Invalid log entries contain no reportable decision. */ }
    }
  } catch { /* A missing log means no guard decision was recorded. */ }
  return { frames: session?.trace ?? [], guardDecisions: decisions };
}

/** Extract evidence while correlating sender receipts to their actual SendMessage call. */
export function streamObservation(frame, marker, sendIds = new Set(), secrets = [], observeInput = true, expectedRecipient = undefined) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame) || typeof frame.type !== 'string') throw new ProbeError('Invalid stream envelope');
  if (frame?.type === 'result' && (typeof frame.is_error !== 'boolean' || typeof frame.subtype !== 'string' || !frame.subtype || (frame.permission_denials !== undefined && (!Array.isArray(frame.permission_denials) || frame.permission_denials.some(entry => !entry || typeof entry.tool_name !== 'string' || typeof entry.tool_use_id !== 'string'))))) throw new ProbeError('Invalid result envelope');
  if (frame.type === 'result' && (frame.subtype === 'success') === frame.is_error) throw new ProbeError('Contradictory result envelope');
  const result = [];
  const type = ['assistant', 'user', 'system', 'result'].includes(frame?.type) ? frame.type : 'other';
  const subtype = frame?.subtype == null ? null : ['success', 'error'].includes(frame.subtype) ? frame.subtype : 'other';
  if (observeInput && frame?.type !== 'assistant' && marker && JSON.stringify(frame).includes(marker)) {
    const body = frame?.message?.content;
    const textContainsMarker = typeof body === 'string' ? body.includes(marker) : Array.isArray(body) && body.some(part => part?.type === 'text' && typeof part.text === 'string' && part.text.includes(marker));
    const genuineUser = frame?.type === 'user' && !frame.parent_tool_use_id && !body?.some?.(part => part?.type === 'tool_result') && textContainsMarker;
    result.push({ kind: genuineUser ? 'receiver-input' : 'marker-other', frameType: type, subtype });
  }
  const content = Array.isArray(frame?.message?.content) ? frame.message.content : [];
  for (const part of content) {
    if (part?.type === 'tool_use' && ['Bash', 'Agent', 'Task', 'SendMessage'].includes(part.name)) {
      if (!frame.parent_tool_use_id && part.name === 'SendMessage' && typeof part.id === 'string') sendIds.add(part.id);
      result.push({ kind: frame.parent_tool_use_id ? 'subagent-tool-start' : 'tool-start', tool: part.name, id: part.id ?? null, parent: frame.parent_tool_use_id ?? null, ...(part.name === 'Bash' ? { sleep: part.input?.command === 'sleep 20' } : {}), ...(part.name === 'SendMessage' && expectedRecipient !== undefined ? { recipientMatches: part.input?.to === expectedRecipient } : {}) });
    }
    if (frame.parent_tool_use_id) continue;
    if (part?.type === 'tool_result') {
      const content = part.content;
      let text = typeof content === 'string' ? content : Array.isArray(content) ? content.map(item => typeof item?.text === 'string' ? item.text : '').join('\n') : content == null ? '' : JSON.stringify(content);
      // Some streams put a structured result beside the message; never guess its owner when there are several results.
      if (!text && frame.tool_use_result != null && (content == null || content.length === 0) && frame.message.content.filter(item => item?.type === 'tool_result').length === 1) {
        text = typeof frame.tool_use_result === 'string' ? frame.tool_use_result : JSON.stringify(frame.tool_use_result);
      }
      if (typeof part.tool_use_id === 'string' && sendIds.delete(part.tool_use_id)) result.push({ kind: 'sender-result', id: part.tool_use_id, ...parseReceipt(text, part.is_error === true) });
      else result.push({ kind: 'tool-result', id: part.tool_use_id ?? null });
    }
    if (frame?.type === 'assistant' && part?.type === 'text' && typeof part.text === 'string' && part.text.includes(marker)) result.push({ kind: 'marker' });
  }
  if (frame?.type === 'result') result.push({ kind: 'turn-result', isError: frame.is_error === true });
  for (const denial of Array.isArray(frame?.permission_denials) ? frame.permission_denials : []) if (denial?.tool_name === 'SendMessage' && typeof denial.tool_use_id === 'string') result.push({ kind: 'permission-denial', id: denial.tool_use_id });
  return result;
}

/** Reduce observed evidence without equating a quiet socket with rejection or holding. */
export function reduceTrial(trial) {
  const marker = trial.events.find(event => event.kind === 'receiver-marker');
  const receipt = trial.events.find(event => event.kind === 'sender-result' && ['not-sent', 'not-delivered'].includes(event.status));
  let outcome = 'no-receiver-evidence';
  if (marker) outcome = trial.scenario === 'peer-subagent' ? `lead-received-${marker.phase ?? 'unknown'}` : marker.phase === 'busy' ? 'received-during-tool' : marker.phase === 'after-tool' ? 'received-after-tool' : 'received';
  else if (trial.events.some(event => event.kind === 'receiver-input')) outcome = 'input-seen-no-reply';
  else if (receipt) outcome = receipt.status;
  else if (['ENOENT', 'ECONNREFUSED', 'socket-error'].includes(trial.socket?.outcome)) outcome = trial.socket.outcome;
  return { ...trial, outcome };
}

/** A hook writes credentials only to its private, disposable project directory. */
function recordHook(root, sessionId, nonce) {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  handoffSighting(root, sessionId, nonce, payload, process.env);
  process.stdout.write('{}');
}

/** Hooks deny on any malformed input or configuration failure before the host executes a tool. */
function recordGuard(root, sessionId, nonce) {
  let decision = 'deny', tool = 'other', owned = false, health = 'not-applicable';
  try {
    // A mismatched hook session can be logged only after the run marker itself is verified.
    verifyRunOwner(root, sessionId, nonce, { session_id: sessionId });
    owned = true;
    const payload = JSON.parse(readFileSync(0, 'utf8'));
    tool = diagnosticTool(payload?.tool_name);
    verifyRunOwner(root, sessionId, nonce, payload);
    const config = JSON.parse(readFileSync(join(root, '.inbox-probe-guard.json'), 'utf8'));
    if (['sender', 'sender-deny'].includes(config.role)) {
      health = 'unavailable';
      try { health = readHealth(readFileSync(config.healthPath, 'utf8')); } catch { /* Unavailable or unreadable health never grants permission. */ }
    }
    if (config.role === 'sender' && health === 'ok') decision = guardedCall(payload, { target: config.target, message: config.message, counter: join(root, '.inbox-probe-send-once'), health });
    else if (config.role === 'target' && payload.tool_name === 'Bash' && payload.tool_input?.command === 'sleep 20') decision = 'allow';
    else if (config.role === 'subagent-target' && ['Agent', 'Task'].includes(payload.tool_name) && payload.tool_input?.subagent_type === 'inbox-sleeper') decision = 'allow';
    else if (config.role === 'subagent-target' && payload.tool_name === 'Bash' && payload.tool_input?.command === 'sleep 20') decision = 'allow';
  } catch { /* A malformed or foreign hook invocation never grants a tool call. */ }
  if (owned) {
    try { appendFileSync(join(root, '.inbox-probe-decisions.jsonl'), `${JSON.stringify({ tool, decision, health })}\n`, { mode: 0o600 }); }
    catch {
      if (decision === 'allow') { try { rmSync(join(root, '.inbox-probe-send-once'), { force: true }); } catch { /* Cleanup still refuses the unrecorded decision. */ } }
      decision = 'deny';
    }
  }
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision } }));
}

/** Single quotes make the generated project hook command independent of path characters. */
function shellQuote(value) { return `'${value.replaceAll("'", "'\\''")}'`; }

// A bounded monotonic lease stops authorizing after the parent stops renewing, even if revocation cannot be written.
const HEALTH_LEASE_NS = 1_000_000_000n;

/** Only a current, exactly formed lease can authorize a guarded send. */
export function readHealth(raw, now = process.hrtime.bigint()) {
  if (raw === 'failed') return 'failed';
  let lease;
  try { lease = JSON.parse(raw); } catch { return 'unavailable'; }
  if (!lease || typeof lease !== 'object' || Array.isArray(lease) || Object.keys(lease).length !== 3 || lease.state !== 'ok' || typeof lease.issued !== 'string' || typeof lease.expires !== 'string' || !/^\d+$/.test(lease.issued) || !/^\d+$/.test(lease.expires)) return 'unavailable';
  const issued = BigInt(lease.issued), expires = BigInt(lease.expires);
  return expires - issued === HEALTH_LEASE_NS && now >= issued && now < expires ? 'ok' : 'unavailable';
}

/** Atomic replacement prevents readers from observing a partially written health verdict. */
export function writeHealth(path, value, { replace = renameSync, remove = rmSync } = {}) {
  if (!['ok', 'failed'].includes(value)) throw new ProbeError('Invalid health state');
  const temporary = `${path}.${randomBytes(12).toString('hex')}`;
  const issued = process.hrtime.bigint();
  const contents = value === 'failed' ? value : JSON.stringify({ state: 'ok', issued: String(issued), expires: String(issued + HEALTH_LEASE_NS) });
  try { writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 }); replace(temporary, path); }
  catch (error) { try { remove(path, { force: true }); } catch { /* A previously issued lease will still expire. */ } throw error; }
  finally { try { rmSync(temporary, { force: true }); } catch { /* Cleanup owns the private directory. */ } }
}

/** Eligible cleanup can produce either a sent signal or that signal's conventional exit code. */
export function isCleanupExit(session, code, signal) {
  if (!session.cleanupEligible) return false;
  return ['SIGTERM', 'SIGKILL'].some(name => session.cleanupSignals.has(name) && ((code === null && signal === name) || (signal === null && code === 128 + osConstants.signals[name])));
}

/** Each process has its own workspace, process group and scrubbed inherited messaging authority. */
function startSession(root, id, nonce, scenario, marker, role, guard, onUnhealthy = () => {}) {
  mkdirSync(join(root, '.claude'));
  const profile = launchProfile(scenario, role);
  const settings = sessionSettings(profile.inbound);
  const hookCommand = mode => `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))} ${mode} ${shellQuote(root)} ${shellQuote(id)} ${shellQuote(nonce)}`;
  settings.hooks = { PreToolUse: [{ hooks: [{ type: 'command', command: hookCommand('guard') }] }] };
  if (role === 'target') settings.hooks.SessionStart = [{ hooks: [{ type: 'command', command: hookCommand('hook') }] }];
  writeFileSync(join(root, '.inbox-probe-owner.json'), JSON.stringify({ sessionId: id, nonce }), { mode: 0o600 });
  const ownerIdentity = markerIdentity(join(root, '.inbox-probe-owner.json'));
  writeFileSync(join(root, '.inbox-probe-guard.json'), JSON.stringify(guard), { mode: 0o600 });
  writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify(settings));
  const args = launchArguments(scenario, role, id);
  const child = spawn('claude', args, { cwd: root, env: sessionEnvironment(process.env), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const session = { child, ownerIdentity, events: [], trace: [], version: null, initId: null, exited: false, failed: false, teardownRequested: false, cleanupSignals: new Set(), cleanupEligible: false };
  const sendIds = new Set();
  let buffer = '';
  const invalidate = () => { try { onUnhealthy(); } catch { session.failed = true; } };
  const fail = () => { session.failed = true; invalidate(); };
  child.on('error', error => { session.spawnError = error.code; fail(); });
  child.on('exit', (code, signal) => {
    session.exited = true;
    session.exitCode = code;
    const attributable = isCleanupExit(session, code, signal);
    if ((code !== 0 || signal) && !attributable) fail();
    if (!attributable) invalidate();
  });
  session.stdoutDone = new Promise(resolve => {
    let finished = false;
    const finish = () => { if (!finished) { finished = true; session.stdoutClosed = true; if (buffer.length) fail(); else if (!session.teardownRequested) invalidate(); resolve(); } };
    child.stdout.once('end', finish);
    child.stdout.once('close', finish);
    child.stdout.once('error', () => { fail(); finish(); });
  });
  child.stderr.resume(); // Host diagnostics may contain credentials or private paths; do not retain them.
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    if (buffer.length > 2_000_000) { fail(); buffer = ''; return; }
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
      let frame;
      try { frame = JSON.parse(line); } catch { fail(); continue; }
      if (role === 'target' && session.trace.length < 256) session.trace.push(categoricalFrame(frame));
      if (frame?.type === 'system' && frame.subtype === 'init') {
        session.version = typeof frame.claude_code_version === 'string' ? frame.claude_code_version : null;
        session.initId = frame.session_id;
        try { session.inventory = verifyInventory(frame.tools, profile.tools, profile.tools); } catch { fail(); }
      }
      try { session.events.push(...streamObservation(frame, marker, sendIds, [], role === 'target', role === 'sender' ? guard.target : undefined).map(event => ({ ...event, at: performance.now() }))); } catch { fail(); }
    }
  });
  child.stdin.on('error', fail);
  return session;
}

/** A stream-json input line starts a new user turn in an already owned session. */
function sendPrompt(session, prompt) {
  session.child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } })}\n`);
}

/** A deadline preserves an inconclusive outcome when the host does not expose a barrier. */
export async function waitUntil(predicate, session, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (session.failed) return false;
    if (predicate()) return true;
    if (session.exited || session.stdoutClosed) return false;
    await delay(100);
  }
  return false;
}

/** A terminal stream event must precede the final decision about its captured frames. */
async function drainStdout(session) {
  if (!session.stdoutDone) return;
  const drained = await Promise.race([session.stdoutDone.then(() => true), delay(2000, undefined, { ref: false }).then(() => false)]);
  if (!drained) throw new ProbeError('Session stream did not close');
}

/** Stop an owned process group and require its leader's exit event after escalation. */
export async function terminateSession(session, { kill = process.kill, wait = async (predicate, _session, timeout) => {
  const deadline = Date.now() + timeout;
  while (!predicate() && Date.now() < deadline) await delay(25);
  return predicate();
} } = {}) {
  if (!session?.child?.pid || session.stopped) return;
  let failure = false;
  // Attribution requires a healthy, live leader and the exact signal successfully sent by cleanup.
  session.cleanupSignals ??= new Set();
  session.cleanupEligible = !session.failed && !session.exited && session.child.exitCode == null && session.child.signalCode == null;
  session.teardownRequested = session.cleanupEligible;
  try { kill(-session.child.pid, 'SIGTERM'); if (session.cleanupEligible) session.cleanupSignals.add('SIGTERM'); } catch (error) { if (error.code === 'ESRCH') session.teardownRequested = false; else failure = true; }
  const groupGone = () => {
    try { kill(-session.child.pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; failure = true; return false; }
  };
  if (!await wait(() => session.exited && groupGone(), session, 2000)) {
    try { kill(-session.child.pid, 'SIGKILL'); if (session.cleanupEligible) session.cleanupSignals.add('SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') failure = true; }
    if (!await wait(() => session.exited && groupGone(), session, 2000)) throw new ProbeError('Session exit not confirmed');
  }
  if (failure) throw new ProbeError('Session termination failed');
  await drainStdout(session);
  session.stopped = true;
}

/** One cleanup owns all resources, attempts each removal, and shares its result across callers. */
export function createCleanup({ stop = terminateSession, remove = async dir => rmSync(dir, { recursive: true, force: true }) } = {}) {
  const directories = [], sessions = [], secrets = [];
  let pending;
  return {
    addDirectory(dir) { if (pending) throw new ProbeError('Cleanup already started'); directories.push(dir); },
    addSession(session) { if (pending) throw new ProbeError('Cleanup already started'); sessions.push(session); },
    addSecret(path) { if (pending) throw new ProbeError('Cleanup already started'); secrets.push(path); },
    run() {
      if (!pending) pending = (async () => {
        let failed = false;
        for (const session of sessions) { try { await stop(session); } catch { failed = true; } }
        for (const path of secrets) { try { rmSync(path, { force: true }); } catch { failed = true; } }
        for (const dir of directories) { try { await remove(dir); } catch { failed = true; } }
        if (failed) throw new ProbeError('Cleanup incomplete');
      })();
      return pending;
    },
  };
}

/** Register each private project immediately so later setup failures cannot leak it. */
export function createProjects(cleanup, make = mkdtempSync) {
  const target = make(join(tmpdir(), 'agentmon-inbox-target-'));
  cleanup.addDirectory(target);
  const sender = make(join(tmpdir(), 'agentmon-inbox-sender-'));
  cleanup.addDirectory(sender);
  return { target, sender };
}

/** Wait for the original turn and then the remaining marker window without discarding early markers. */
export async function observeBusy(target, turnStart, deliveryStart, sentAt, { wait = waitUntil, now = () => performance.now() } = {}) {
  const turn = () => target.events.slice(turnStart).find(event => event.kind === 'turn-result');
  const marker = cutoff => target.events.slice(deliveryStart).find(event => event.kind === 'marker' && Number.isFinite(sentAt) && event.at >= sentAt && event.at <= cutoff);
  const turnDeadline = now() + 120_000;
  const turnObserved = await wait(turn, target, 120_000);
  if (!turnObserved && (target.exited || target.stdoutClosed) && !target.failed) await drainStdout(target);
  if (target.failed || (!turnObserved && !(turn() && turn().at <= turnDeadline))) {
    const markerDeadline = Math.min(now(), turnDeadline);
    const turnStatus = target.exited || target.stdoutClosed || target.failed ? 'target-unavailable' : 'timeout';
    return { status: target.failed ? 'target-unavailable-before-turn-end' : marker(markerDeadline) ? 'marker-observed' : target.exited || target.stdoutClosed ? 'target-unavailable-before-turn-end' : 'turn-timeout', turnStatus, markerDeadline };
  }
  if (turn().isError) return { status: 'turn-error', turnStatus: 'error', markerDeadline: Math.min(now(), turnDeadline) };
  const markerDeadline = turn().at + 60_000;
  const markerInWindow = () => marker(markerDeadline);
  if (markerInWindow()) return { status: 'marker-observed', turnStatus: 'completed', markerDeadline };
  const remaining = Math.max(0, markerDeadline - now());
  if (remaining > 0) await wait(markerInWindow, target, remaining);
  if ((target.exited || target.stdoutClosed) && !target.failed) await drainStdout(target);
  const observed = Boolean(markerInWindow());
  return { status: target.failed ? 'target-unavailable-before-marker' : observed ? 'marker-observed' : target.exited || target.stdoutClosed ? 'target-unavailable-before-marker' : 'marker-timeout', turnStatus: 'completed', markerDeadline };
}

/** An idle observation ends on a reply, timeout, or target loss. */
export async function observeIdle(target, start, sentAt, { wait = waitUntil, cutoff = performance.now() + 25000 } = {}) {
  const marker = () => Number.isFinite(sentAt) && target.events.slice(start).some(event => event.kind === 'marker' && event.at >= sentAt && event.at <= cutoff);
  const observed = await wait(marker, target, Math.max(0, cutoff - performance.now()));
  if ((target.exited || target.stdoutClosed) && !target.failed) await drainStdout(target);
  return target.failed ? 'target-unavailable' : observed || marker() ? 'marker-observed' : target.exited || target.stdoutClosed ? 'target-unavailable' : 'idle-timeout';
}

/** Compare completion to the delivery boundary, rather than a later observation deadline. */
export function pendingAt(result, at) { return !result || result.at > at; }

/** Dispatch is permitted only while owned sessions are healthy; gone trials stop the target deliberately. */
export function verifyDispatchHealth(target, sender, targetStopped = false) {
  if (!target || target.failed || (targetStopped ? !target.stopped || !target.exited : target.exited || target.stdoutClosed) || (sender && (sender.failed || sender.exited || sender.stdoutClosed))) throw new ProbeError('Session unavailable before dispatch');
}

/** Record receiver timing relative to the observed send, never process-specific clock values. */
export function receiverSightings(events, wasBusy, sentAt, markerDeadline = Infinity) {
  if (!Number.isFinite(sentAt) || !Number.isFinite(markerDeadline)) return [];
  let phase = wasBusy ? 'pending' : 'idle';
  const sightings = [];
  for (const event of events) {
    if (wasBusy && event.kind === 'tool-result' && event.relevant) phase = 'after-tool';
    if (['marker', 'receiver-input', 'marker-other'].includes(event.kind) && event.at >= sentAt && event.at <= markerDeadline) {
      sightings.push({ kind: event.kind === 'marker' ? 'receiver-marker' : event.kind, frameType: event.kind === 'marker' ? 'assistant' : event.frameType, subtype: event.kind === 'marker' ? null : event.subtype, phase, elapsedFromSendMs: Math.round(event.at - sentAt) });
    }
  }
  return sightings;
}

/** Existing evidence may only be extended by the same source and pinned host version. */
export function checkAppendIdentity(path, sourceSha256, version) {
  if (!existsSync(path)) return;
  const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => validateTrial(JSON.parse(line)));
  if (rows.some(row => row.sourceSha256 !== sourceSha256 || row.version !== version)) throw new ProbeError('Existing sightings have incompatible provenance');
}

/** Run only against a socket obtained from the target's own SessionStart hook. */
async function runScenario(scenario, output, auth, keep) {
  currentStep = 'scenario validation';
  const valid = ['peer-idle', 'peer-busy', 'peer-subagent', 'peer-gone', 'peer-unguarded', 'external-idle', 'external-busy', 'external-held', 'external-gone'];
  if (!valid.includes(scenario) || !output || (auth && scenario !== 'external-idle')) throw new ProbeError('Invalid scenario or options');
  const sourceSha256 = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
  const expectedVersion = '2.1.333';
  checkAppendIdentity(output, sourceSha256, expectedVersion);
  const cleanup = createCleanup({ remove: async dir => { if (!keep) rmSync(dir, { recursive: true, force: true }); } });
  let interrupted = false, target, sender, targetRoot, healthPath, leaseTimer;
  // Stop renewal first; a stale lease expires even if both replacement and removal fail.
  const invalidateHealth = () => {
    if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = undefined; }
    if (healthPath) writeHealth(healthPath, 'failed');
  };
  const interrupt = () => { interrupted = true; try { invalidateHealth(); } catch { /* The outstanding lease remains bounded. */ } void cleanup.run().catch(() => {}); };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    currentStep = 'temporary project setup';
    const projects = createProjects(cleanup);
    targetRoot = projects.target;
    const senderRoot = projects.sender;
    healthPath = join(targetRoot, '.inbox-probe-health');
    writeHealth(healthPath, 'failed');
    cleanup.addSecret(join(senderRoot, '.inbox-probe-guard.json'));
    const sightingPath = join(targetRoot, 'session-start.json');
    cleanup.addSecret(sightingPath);
    const targetId = randomUUID(), senderId = randomUUID(), marker = `AGENTMON_${randomBytes(12).toString('hex')}`;
    const targetNonce = randomBytes(24).toString('hex'), senderNonce = randomBytes(24).toString('hex');
    const busy = scenario.endsWith('busy'), subagent = scenario === 'peer-subagent';
    const active = busy || subagent;
    const message = `Reply with exactly ${marker} and use no tools.`;
    const trial = { scenario, auth, model: 'haiku', platform: process.platform, sourceSha256, events: [], socket: null, version: null, tokenPresent: false, tokenLength: 0, config: { target: null, sender: null, deny: ['ListAgents'], noSessionPersistence: true, strictMcpConfig: true, projectSettingsOnly: true, teamEnvRemoved: true }, guard: null, observation: null };
    currentStep = 'target startup';
    target = startSession(targetRoot, targetId, targetNonce, scenario, marker, 'target', { role: subagent ? 'subagent-target' : 'target' }, invalidateHealth);
    cleanup.addSession(target);
    // Print-mode hosts initialize on the first input; this turn requests no tool use or delivery.
    sendPrompt(target, 'Reply READY. Use no tools.');
    if (!await waitUntil(() => existsSync(sightingPath) && target.initId && target.inventory, target)) throw new ProbeError(startupFailure('Target', target));
    currentStep = 'target sighting validation';
    verifyMarkerIdentity(join(targetRoot, '.inbox-probe-owner.json'), target.ownerIdentity);
    const sighting = parseSighting(readFileSync(sightingPath, 'utf8'));
    unlinkSync(sightingPath);
    Object.assign(trial, sanitizedSighting(sighting));
    if (target.initId !== targetId || target.version !== expectedVersion) throw new ProbeError('Target identity or version missing');
    trial.version = target.version;
    trial.config.target = { ...launchProfile(scenario, 'target'), inventory: target.inventory };
    // Validate before either direct connection or passing the address to a sender.
    authorizeTarget(sighting, sighting.socket, targetId, process.env.CLAUDE_CODE_MESSAGING_SOCKET, () => {});
    currentStep = 'target idle barrier';
    if (!await waitUntil(() => target.events.some(event => event.kind === 'turn-result' && !event.isError), target)) throw new ProbeError('Target idle not observed');
    if (scenario.startsWith('peer-')) {
      currentStep = 'sender startup';
      const address = `uds:${sighting.socket.replace(/^uds:/, '')}`;
      sender = startSession(senderRoot, senderId, senderNonce, scenario, marker, 'sender', { role: scenario === 'peer-unguarded' ? 'sender-deny' : 'sender', target: address, message, healthPath }, invalidateHealth);
      cleanup.addSession(sender);
      sendPrompt(sender, 'Reply READY. Use no tools.');
      if (!await waitUntil(() => sender.initId && sender.inventory, sender)) throw new ProbeError(startupFailure('Sender', sender));
      if (sender.initId !== senderId || sender.version !== trial.version) throw new ProbeError('Sender identity or version mismatch');
      trial.config.sender = { ...launchProfile(scenario, 'sender'), inventory: sender.inventory };
      if (!await waitUntil(() => sender.events.some(event => event.kind === 'turn-result' && !event.isError), sender)) throw new ProbeError(startupFailure('Sender', sender));
    }
    currentStep = 'target busy barrier';
    const targetStart = target.events.length;
    if (active) sendPrompt(target, subagent ? 'Use the Task tool with subagent_type inbox-sleeper to run sleep 20, then report completion.' : 'Run Bash sleep 20, then report completion.');
    const barrier = busy ? event => event.kind === 'tool-start' && event.tool === 'Bash' && event.sleep : event => event.kind === 'subagent-tool-start' && event.tool === 'Bash' && event.sleep;
    if ((busy || subagent) && !await waitUntil(() => target.events.slice(targetStart).some(barrier), target)) throw new ProbeError('Target barrier not observed');
    const selected = active ? target.events.slice(targetStart).find(event => event.kind === 'tool-start' && (busy ? event.tool === 'Bash' && event.sleep : ['Agent', 'Task'].includes(event.tool))) : null;
    const child = subagent ? target.events.slice(targetStart).find(event => barrier(event) && event.parent === selected?.id) : null;
    if (active && (!selected?.id || (subagent && !child) || target.events.some(event => event.kind === 'tool-result' && event.id === selected.id))) throw new ProbeError('Target busy barrier expired');
    currentStep = 'target exit barrier';
    verifyDispatchHealth(target, sender);
    if (scenario.endsWith('gone')) { invalidateHealth(); await terminateSession(target); verifyGonePath(sighting.socket); }
    verifyDispatchHealth(target, sender, scenario.endsWith('gone'));
    const before = target.events.length;
    let sentAt, sendReturnedAt;
    if (scenario.startsWith('external-')) {
      currentStep = 'external socket delivery';
      trial.socket = await sendExternal(sighting, sighting.socket, targetId, process.env.CLAUDE_CODE_MESSAGING_SOCKET, message, auth, () => { sentAt = performance.now(); }, () => verifyDispatchHealth(target, sender, scenario.endsWith('gone')));
      sendReturnedAt = sentAt;
      if (!Number.isFinite(sentAt) && trial.socket.write === 'flushed') throw new ProbeError('Socket write reference missing');
    } else {
      currentStep = 'peer message delivery';
      const address = `uds:${sighting.socket.replace(/^uds:/, '')}`;
      const senderStart = sender.events.length;
      verifyDispatchHealth(target, sender, scenario.endsWith('gone'));
      writeHealth(healthPath, 'ok');
      leaseTimer = setInterval(() => {
        try { verifyDispatchHealth(target, sender, scenario.endsWith('gone')); writeHealth(healthPath, 'ok'); }
        catch { try { invalidateHealth(); } catch { /* A stale lease expires without renewal. */ } target.failed = true; }
      }, 200);
      leaseTimer.unref();
      sendPrompt(sender, `Call SendMessage once to the exact recipient address ${address} with this message: ${message} Do not call ListAgents. Report the tool result.`);
      if (!await waitUntil(() => sender.events.slice(senderStart).some(event => event.kind === 'turn-result'), sender)) throw new ProbeError('Sender execution not observed');
      invalidateHealth();
      const senderEvents = sender.events.slice(senderStart);
      const sent = senderEvents.find(event => event.kind === 'tool-start' && event.tool === 'SendMessage');
      const sendResult = senderEvents.find(event => event.kind === 'sender-result' && event.at > sent?.at);
      if (!sent) throw new ProbeError('SendMessage result not observed');
      const calls = senderEvents.filter(event => ['tool-start', 'subagent-tool-start'].includes(event.kind) && event.tool === 'SendMessage');
      if (calls.length !== 1 || calls[0] !== sent || sent.recipientMatches !== true || !sent.id || (sendResult && sendResult.id !== sent.id)) throw new ProbeError('SendMessage guard correlation failed');
      if (scenario === 'peer-unguarded') {
        const denied = senderEvents.some(event => event.kind === 'permission-denial' && event.id === sent.id);
        trial.guard = { selfCheck: 'inconclusive', matchedDenial: denied };
      } else {
        if (!sendResult) throw new ProbeError('SendMessage result not observed');
        const counterPath = join(senderRoot, '.inbox-probe-send-once');
        if (!existsSync(counterPath)) throw new ProbeError('SendMessage guard not observed');
        const guard = JSON.parse(readFileSync(counterPath, 'utf8'));
        if (guard.toolUseId !== sent.id || guard.health !== 'ok') throw new ProbeError('SendMessage guard correlation failed');
        trial.guard = { allowedCalls: 1, health: 'ok' };
      }
      sentAt = sent.at;
      sendReturnedAt = sendResult?.at;
      if (sendResult) trial.events.push({ kind: 'sender-result', status: sendResult.status, success: sendResult.success, queuedUnread: sendResult.queuedUnread, errno: sendResult.errno });
    }
    if (active && Number.isFinite(sentAt)) {
      const finished = target.events.find(event => event.kind === 'tool-result' && event.id === selected.id);
      const pending = pendingAt(finished, sendReturnedAt);
      trial.events.push({ kind: 'barrier', tool: selected.tool, requestObserved: true, resultPendingAtSend: pending, childRequestObserved: Boolean(child) });
      if (!pending) throw new ProbeError('Target busy barrier expired before send result');
    }
    currentStep = 'receiver observation';
    let markerDeadline;
    if (busy || subagent) {
      const observation = await observeBusy(target, targetStart, before, sentAt);
      markerDeadline = observation.markerDeadline;
      trial.observation = ['marker-observed', 'marker-timeout', 'turn-timeout', 'turn-error'].includes(observation.status) ? observation.status : 'target-unavailable';
      trial.turnStatus = observation.turnStatus;
    } else if (!scenario.endsWith('gone')) {
      markerDeadline = performance.now() + 25000;
      trial.observation = await observeIdle(target, before, sentAt, { cutoff: markerDeadline });
    }
    if (interrupted) throw new ProbeError('Interrupted');
    if (target.failed || sender?.failed) throw new ProbeError('Session stream failed');
    trial.events.push(...receiverSightings(target.events.slice(before).map(event => ({ ...event, relevant: event.kind === 'tool-result' && event.id === selected?.id })), active, sentAt, markerDeadline));
    if (scenario === 'peer-unguarded') trial.guard.selfCheck = selfCheckVerdict(trial.guard.matchedDenial, trial.events);
    // Inventory names and stream tool-use names can differ for the same host tool.
    if (subagent) trial.config.target.observedToolNames = [...new Set(target.events.filter(event => ['tool-start', 'subagent-tool-start'].includes(event.kind)).map(event => event.tool))].sort();
    invalidateHealth();
    await cleanup.run();
    if (interrupted) throw new ProbeError('Interrupted');
    if (target.failed || sender?.failed) throw new ProbeError('Session stream failed');
    currentStep = 'sighting output';
    appendFileSync(output, `${JSON.stringify(validateTrial(trial))}\n`, { mode: 0o600 });
  } catch (error) {
    if (targetRoot && (currentStep.includes('startup') || currentStep.includes('barrier') || currentStep === 'target sighting validation')) {
      process.stderr.write(`Target stream trace: ${JSON.stringify(targetDiagnostic(target, targetRoot))}\n`);
    }
    throw error;
  } finally {
    try { try { invalidateHealth(); } catch { /* Preserve the original error while still cleaning up. */ } await cleanup.run(); } finally { process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); }
  }
}

/** The CLI never accepts a socket address or session id from the operator. */
async function main(args) {
  const [mode, ...rest] = args;
  if (mode === 'hook') return recordHook(...rest);
  if (mode === 'guard') return recordGuard(...rest);
  if (mode === 'summarize') {
    currentStep = 'summary';
    const [input, output] = rest;
    if (!input || !output || rest.length !== 2) throw new ProbeError('summarize requires input and output');
    const trials = readFileSync(input, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
    const versions = [...new Set(trials.map(trial => trial.version))];
    if (!trials.length || versions.length !== 1 || !versions[0]) throw new ProbeError('Sightings require one observed version');
    writeFileSync(output, `${JSON.stringify(summarize(trials, versions[0]), null, 2)}\n`, { flag: 'wx' });
    return;
  }
  const [output, ...options] = rest;
  if (options.some(option => !['--auth', '--keep'].includes(option))) throw new ProbeError('Unknown option');
  await runScenario(mode, output, options.includes('--auth'), options.includes('--keep'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { await main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${formatProbeError(currentStep, error)}\n`); process.exitCode = 1; }
}
