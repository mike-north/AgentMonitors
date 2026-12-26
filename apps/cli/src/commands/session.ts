/** Session commands register host identities and maintain their daemon lifecycle. */
import { Command, Option } from 'commander';
import { observeCodexHost, writeHostObservation } from '../codex-host-mode.js';
import { writeCodexDiagnostic } from '../codex-hook-diagnostics.js';
import { deadlineWait, runCodexHook } from '../codex-hook-deadline.js';
import { acquireCodexSessionLock } from '../codex-session-lock.js';
import {
  readCodexSessionEndMarker,
  writeCodexSessionEndMarker,
} from '../codex-session-end-marker.js';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  claudeCodeAdapter,
  codexAdapter,
  DEFAULT_SESSION_DORMANCY_MS,
  detectClaudeCodeHostProcess,
  scanMonitors,
  shellSingleQuote,
  type AgentSessionRecord,
  type DeliveryClaim,
} from '@agentmonitors/core';
import { reportError } from '../output.js';
import {
  closeSessionClient,
  daemonStatusClient,
  listSessionsClient,
  openSessionClient,
} from '../runtime-client.js';
import { probeDaemon, resolveSocketPath } from '../daemon-ipc.js';
import {
  DAEMON_START_WAIT_MS,
  describeIncompatibleDaemon,
  resolveStartTarget,
  recordDaemonServing,
  START_LAUNCH_ENV,
  startOrJoinDaemon,
} from '../daemon-start.js';
import {
  readLocalState,
  writeLocalState,
  type LocalState,
} from '../local-state.js';
import { workspacePaths } from '../workspace-paths.js';
import { cliEntry } from '../detached-spawn.js';
import { readHookPayload } from '../hook-payload.js';
import { waitForBaselines } from '../baseline-wait.js';
import { hookWorkspacePath } from '../hook-workspace.js';
import { recordHostTranscriptPath } from '../host-evidence-record.js';
import {
  renderMonitoringDisabledAdvisory,
  type HookDeliveryOutput,
} from '../hook-deliver-render.js';
import {
  reserveRenderAndCommitHookDelivery,
  writeAndCommitHookDelivery,
  writeStreamChunk,
  serializeHookOutput,
  matchesHookSession,
} from './hook.js';
import {
  reportManualDaemonError,
  resolveManualDaemonSocketPath,
} from '../manual-daemon.js';
import { withInProcessStoreFallback } from '../manual-store-fallback.js';
import { findWorkspaceRoot } from '../workspace-resolution.js';

/**
 * The workspace whose daemon -- or, with none running, whose persisted store
 * (issue #802) -- `session list` / `session close` use. Defaults the same way
 * the socket lookup does, so both paths reach the same workspace.
 */
function resolveManualWorkspace(workspace?: string): string {
  return path.resolve(
    workspace ?? process.env['CLAUDE_PROJECT_DIR'] ?? findWorkspaceRoot(),
  );
}

/**
 * Reserve → render → write → commit the SessionStart post-compact recap for
 * `sessionId`, via the `write` seam (never `commit`ting until `write` has
 * fully succeeded — see `reserveRenderAndCommitHookDelivery` /
 * `writeAndCommitHookDelivery` in `hook.ts`, whose exact flow this reuses
 * verbatim, so the `start` action below is a thin caller rather than a
 * second, divergent copy of the ordering).
 *
 * Extracted as its own function (issue #442, PR #442 round-17 review) so
 * `session start`'s ACTUAL command wiring is independently testable against
 * an injectable `write` seam without needing the full CLI action's
 * stdin/socket/daemon-boot plumbing. Before this extraction, the recap
 * ordering tests exercised `hook.ts`'s shared helpers directly, without ever
 * importing or invoking anything from `session.ts` — so reverting the
 * `start` action to its old direct-`claimDeliveryClient` wiring would have
 * left every one of those tests green (a mutation-blind regression gap).
 *
 * Returns `null` when there is nothing to reserve (a fresh session) or when
 * commit resolves `null` because the reservation lapsed; rejects after
 * releasing the reservation when `write` fails; returns the committed claim
 * otherwise.
 */
export async function deliverSessionStartRecap(
  sessionId: string,
  socketPath: string,
  write: (output: HookDeliveryOutput) => void | Promise<void>,
): Promise<DeliveryClaim | null> {
  const flow = await reserveRenderAndCommitHookDelivery(
    sessionId,
    'post-compact',
    socketPath,
    'SessionStart',
  );
  if (!flow) return null;
  return writeAndCommitHookDelivery(flow, write);
}

function describeMissingSessionId(command: string, outcome: string): string {
  return (
    `AgentMon: ${command}: no session_id in the stdin payload (it is missing or ` +
    `not a JSON object); no session was ${outcome}. Pipe a hook payload, as \`agentmonitors ${command} --help\` shows.`
  );
}

/** Help for a command that reads a host hook payload on stdin. */
function stdinPayloadHelp(command: string, eventName: string): string {
  return `
Input:
  Reads a host hook payload, one JSON object, from stdin. \`session_id\` (the
  host's session id) is required. The workspace is $CLAUDE_PROJECT_DIR when
  set, else \`cwd\`, else the current directory. With a missing or unreadable
  payload it writes one line to stderr, nothing to stdout, and exits 0, so a
  hook never interrupts the host.

Example:
  echo '{"session_id":"h1","cwd":"/abs/path/to/project","hook_event_name":"${eventName}"}' \\
    | agentmonitors ${command}
`;
}

/**
 * The coordination file as it is now, for a write that follows a slow boot:
 * another command may have written to it since it was first read. `undefined`
 * when monitoring was turned off meanwhile, which a write must not undo.
 */
function latestEnabledState(workspacePath: string): LocalState | undefined {
  const latest = readLocalState(workspacePath);
  return latest.enabled ? latest : undefined;
}

/**
 * How long the advisory host observation waits for the lifecycle lock. Kept
 * short so an orphaned lock does not spend the time registration needs.
 */
const HOST_OBSERVATION_LOCK_WAIT_MS = 100;

/** Lock errors leave lifecycle actions on their existing best-effort path. */
async function acquireLifecycleLock(
  workspacePath: string,
  hostSessionId: string,
  waitMs?: number,
): Promise<(() => void) | undefined> {
  try {
    return await acquireCodexSessionLock(workspacePath, hostSessionId, waitMs);
  } catch {
    return undefined;
  }
}

/** The `session list` suffix for a session's host-process evidence (002 §6.3). */
/** @internal */
export function describeHostProcess(session: AgentSessionRecord): string {
  const host = session.hostProcess;
  if (host === undefined) return '';
  return host.kind === 'identified'
    ? `  host pid ${String(host.pid)}`
    : '  host unknown';
}

/** The `session list` suffix for a suspended session and its fixed expiry (002 §6.3). */
/** @internal */
export function describeSuspension(session: AgentSessionRecord): string {
  if (session.status !== 'suspended') return '';
  const expires = session.suspensionExpiresAt?.toISOString() ?? 'unknown';
  return `  suspended since ${session.suspendedAt?.toISOString() ?? 'unknown'}, expires ${expires}`;
}

/**
 * What a person opening a session by hand needs to know about losing it (002
 * §6.2, §10.2, issue #808). `reapAfterMs` is the running daemon's setting, or
 * `undefined` when none can say. Nothing is returned when that daemon has idle
 * reaping off.
 * @internal
 */
export function describeDormancyRisk(input: {
  reapAfterMs: number | undefined;
  daemonRunning: boolean;
  workspacePath: string;
  explicitSocket?: string | undefined;
}): string | undefined {
  if (input.reapAfterMs === 0) return undefined;
  const socket =
    input.explicitSocket === undefined
      ? ''
      : ` --socket ${shellSingleQuote(input.explicitSocket)}`;
  // `daemon run` and `daemon stop` resolve their defaults from the directory
  // they run in.
  const cd =
    input.workspacePath === process.cwd()
      ? ''
      : `cd ${shellSingleQuote(input.workspacePath)} && `;
  const stop = input.daemonRunning
    ? `\`${cd}agentmonitors daemon stop${socket}\`, then `
    : '';
  const reaping =
    input.reapAfterMs === undefined
      ? 'A daemon with idle reaping on (the default) then stops'
      : `This daemon has idle reaping on (--reap-after-ms ${String(input.reapAfterMs)}), so it then stops`;
  // Nothing tells an older daemon apart, and it would ignore the reads.
  const olderDaemon = input.daemonRunning
    ? ', but not on a daemon started by an earlier release'
    : '';
  return (
    `Note: this session goes dormant after ${String(DEFAULT_SESSION_DORMANCY_MS / 60_000)} minutes without activity ` +
    `(\`events list\` or \`events ack\` for it counts as activity${olderDaemon}). ` +
    `${reaping} if nothing else keeps it up. To keep it running: ${stop}` +
    `\`${cd}agentmonitors daemon run --detach --reap-after-ms 0${socket}\` ` +
    '(add your monitors directory if it is not `.claude/monitors`).'
  );
}

export const sessionCommand = new Command('session').description(
  'Manage agent sessions tracked by AgentMon',
);

sessionCommand
  .command('open')
  .description('Open or resume an agent session')
  .requiredOption(
    '--host-session-id <id>',
    'Host session id from the integrating runtime (required)',
  )
  .option(
    '--workspace <path>',
    'Workspace path for the session (defaults to the enclosing project of the current directory; resolved to an absolute path, same as `doctor`)',
  )
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option('--agent-identity <id>', 'Explicit AgentMon identity')
  .option('--hook-state-path <path>', 'Override hook-state file path')
  .addOption(
    new Option('--role <role>', 'Session role')
      .choices(['lead', 'subagent'])
      .default('lead'),
  )
  .addOption(
    new Option('--format <format>', 'Output format')
      // `id` prints just the bare session id (no JSON parsing needed) -- the
      // common case for verification recipes that only need to capture the
      // AgentMon session id for later commands (issue #338, item 4).
      .choices(['text', 'json', 'id'])
      .default('text'),
  )
  .action(
    async (options: {
      hostSessionId: string;
      workspace?: string;
      socket?: string;
      agentIdentity?: string;
      hookStatePath?: string;
      role: 'lead' | 'subagent';
      format: string;
    }) => {
      try {
        // Resolve to an absolute, normalized path the SAME way `doctor` and
        // `daemon once`/`daemon run` do (issue #335) — an unresolved relative
        // value (or a trailing slash / `.`/`..` segment) would be stored
        // verbatim on the session record and silently fail the exact-string
        // workspace match `doctor`'s lead-session check performs, even though
        // it is the same directory.
        const workspace = path.resolve(
          options.workspace ?? findWorkspaceRoot(),
        );
        const socket = resolveManualDaemonSocketPath(options.socket, workspace);
        const input = {
          ...claudeCodeAdapter.createSessionInput({
            hostSessionId: options.hostSessionId,
            workspacePath: workspace,
            ...(options.agentIdentity
              ? { agentIdentity: options.agentIdentity }
              : {}),
            role: options.role,
            ...(options.hookStatePath
              ? { hookStatePath: options.hookStatePath }
              : {}),
          }),
          // A person's explicit open is a registration: it may reopen a
          // session that an earlier end closed (002 §6.1).
          registeredAt: new Date(),
        };
        // With no daemon running, register the session in the workspace's
        // persisted store (issue #802): the next `daemon once` (or a daemon
        // started later) projects into it like any other lead session.
        const { result: session, via } = await withInProcessStoreFallback(
          {
            workspacePath: workspace,
            explicitWorkspace: options.workspace !== undefined,
            explicitSocket: options.socket,
          },
          () => openSessionClient(input, socket),
          (runtime) => runtime.openSession(input),
        );
        if (options.format === 'json') {
          console.log(JSON.stringify(session, null, 2));
          return;
        }
        if (options.format === 'id') {
          console.log(session.id);
        } else {
          console.log(`Opened session: ${session.id}`);
          console.log(`Agent identity: ${session.agentIdentity}`);
          console.log(`Hook state: ${session.hookStatePath}`);
        }
        const daemonRunning = via === 'daemon';
        const note = describeDormancyRisk({
          // The session is already open, so a failed status read only loses
          // the daemon's own setting.
          reapAfterMs: daemonRunning
            ? await daemonStatusClient(socket).then(
                (status) => status.reapAfterMs,
                () => undefined,
              )
            : undefined,
          daemonRunning,
          workspacePath: workspace,
          explicitSocket: options.socket,
        });
        // stderr, so stdout stays the id or the three documented lines.
        if (note !== undefined) console.error(note);
      } catch (error) {
        reportManualDaemonError(error, options.format === 'json', {
          action: 'Session open',
          checkCommand: 'agentmonitors session list',
        });
      }
    },
  );

sessionCommand
  .command('close')
  .description('Mark an agent session dormant')
  .argument('<sessionId>', 'AgentMon session id')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option(
    '--workspace <path>',
    'Workspace whose daemon or persisted store holds the session (defaults to $CLAUDE_PROJECT_DIR, else the enclosing project of the current directory)',
  )
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .action(
    async (
      sessionId: string,
      options: { socket?: string; workspace?: string; format: string },
    ) => {
      try {
        const workspace = resolveManualWorkspace(options.workspace);
        const { result: session } = await withInProcessStoreFallback(
          {
            workspacePath: workspace,
            explicitWorkspace: options.workspace !== undefined,
            explicitSocket: options.socket,
          },
          () =>
            closeSessionClient(
              sessionId,
              resolveManualDaemonSocketPath(options.socket, workspace),
            ),
          (runtime) => runtime.closeSession(sessionId),
        );
        if (options.format === 'json') {
          console.log(JSON.stringify(session, null, 2));
          return;
        }
        console.log(`Closed session: ${session.id}`);
      } catch (error) {
        reportManualDaemonError(error, options.format === 'json', {
          action: 'Session close',
          checkCommand: 'agentmonitors session list',
        });
      }
    },
  );

sessionCommand
  .command('list')
  .description('List known agent sessions')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option(
    '--workspace <path>',
    'Workspace whose daemon or persisted store to read (defaults to $CLAUDE_PROJECT_DIR, else the enclosing project of the current directory)',
  )
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .action(
    async (options: {
      socket?: string;
      workspace?: string;
      format: string;
    }) => {
      try {
        const workspace = resolveManualWorkspace(options.workspace);
        const { result: sessions } = await withInProcessStoreFallback(
          {
            workspacePath: workspace,
            explicitWorkspace: options.workspace !== undefined,
            explicitSocket: options.socket,
          },
          () =>
            listSessionsClient(
              resolveManualDaemonSocketPath(options.socket, workspace),
            ),
          (runtime) => runtime.listSessions(),
        );
        if (options.format === 'json') {
          console.log(JSON.stringify(sessions, null, 2));
          return;
        }
        if (sessions.length === 0) {
          console.log('No sessions found.');
          return;
        }
        for (const session of sessions) {
          console.log(
            `${session.id}  ${session.status}  ${session.agentIdentity}  ${session.workspacePath ?? '(global)'}${describeHostProcess(session)}${describeSuspension(session)}`,
          );
        }
      } catch (error) {
        reportManualDaemonError(error, options.format === 'json');
      }
    },
  );

/** Start a detached Codex registration that may outlive the host's hook deadline. */
function spawnBackgroundRegistration(
  payload: unknown,
  startedAt: number,
  launchId: string,
): void {
  const child = spawn(
    process.execPath,
    [cliEntry(), 'hook', 'session-start', '--host', 'codex'],
    {
      detached: true,
      stdio: ['pipe', 'ignore', 'ignore'],
      env: {
        ...process.env,
        AGENTMONITORS_CODEX_REGISTER_BACKGROUND: '1',
        AGENTMONITORS_CODEX_STARTED_AT: String(startedAt),
        [START_LAUNCH_ENV]: launchId,
      },
    },
  );
  child.on('error', () => {
    /* Registration is best effort. */
  });
  child.stdin.on('error', () => {
    /* A failed child may close its input. */
  });
  child.stdin.end(JSON.stringify(payload));
  child.unref();
}

/**
 * `session start`'s actual Commander action handler, extracted and exported
 * (issue #442, PR #442 round-18 review) so a test can drive the REAL command
 * wiring — not just the `deliverSessionStartRecap` helper it calls — end to
 * end. Before this extraction, every ordering regression in
 * `session-start-recap-ordering.test.ts` called `deliverSessionStartRecap`
 * directly; reverting only this file's call site (~what is now the
 * `deliverSessionStartRecap` call below) back to a direct
 * `claimDeliveryClient` → render → un-awaited `process.stdout.write` — while
 * leaving `deliverSessionStartRecap` itself unused and in place — left every
 * one of those tests green, a mutation-blind regression gap. `.action()`
 * below calls this function VERBATIM; do not add logic between them.
 */
export async function runSessionStartAction(
  host: 'claude' | 'codex' = 'claude',
): Promise<void> {
  const entryTime = Date.now();
  const background =
    host === 'codex' &&
    process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'] === '1';
  const recordedStart = background
    ? Number(process.env['AGENTMONITORS_CODEX_STARTED_AT'])
    : entryTime;
  const startedAt =
    Number.isFinite(recordedStart) && recordedStart > 0
      ? recordedStart
      : undefined;
  // Both hosts supply identity and workspace through the hook JSON on stdin.
  const payload = await deadlineWait(
    readHookPayload(host === 'codex' ? 500 : undefined, host),
  );
  if (host === 'codex' && payload.hook_event_name !== 'SessionStart') return;
  const hostSessionId = payload.session_id;
  if (!hostSessionId) {
    // Session lifecycle work requires a host identity. Say so on stderr;
    // stdout and the exit code stay as the hook contract requires (005 §10.4).
    if (host === 'claude')
      console.error(describeMissingSessionId('session start', 'registered'));
    return;
  }

  const workspacePath = hookWorkspacePath(host, payload);

  const state = readLocalState(workspacePath);
  if (!state.enabled) {
    // Quick-exit: monitoring not enabled here. A silent quick-exit is a
    // dead-end for a user who authored monitors and simply missed the
    // enable step (issue #269) — they get zero signal forever. So before
    // exiting, check whether the project actually has monitor definitions
    // sitting unwatched; if so, surface a one-line advisory through the
    // SAME additionalContext mechanism used by the recap below. Still
    // exits 0 and still does NOT open a session or boot a daemon — this
    // is advisory only (non-goals: never auto-enable, never boot).
    //
    // A workspace with NO monitor definitions stays fully silent (never
    // nag a user who hasn't opted in at all yet).
    const disabledMonitorsDir = path.join(workspacePath, '.claude', 'monitors');
    const scan = await deadlineWait(scanMonitors(disabledMonitorsDir));
    const monitorCount = scan.monitors.length + scan.errors.length;
    if (monitorCount > 0) {
      const advisory = renderMonitoringDisabledAdvisory(
        monitorCount,
        'SessionStart',
      );
      // stdout is the SessionStart hook's wire channel — see the identical
      // note on the recap write below.
      if (host === 'codex') {
        await writeStreamChunk(
          process.stdout,
          serializeHookOutput(advisory, host),
        );
      } else {
        process.stdout.write(JSON.stringify(advisory));
      }
    }
    return;
  }

  if (host === 'claude') {
    // The channel uses this path to locate host confirmation (006 §4.5.2).
    recordHostTranscriptPath(hostSessionId, payload.transcript_path);
  }

  const paths = workspacePaths(workspacePath);
  if (host === 'codex' && !background && startedAt !== undefined) {
    try {
      const observation = await deadlineWait(observeCodexHost(process.ppid));
      const release = await acquireLifecycleLock(
        workspacePath,
        hostSessionId,
        HOST_OBSERVATION_LOCK_WAIT_MS,
      );
      if (release) {
        try {
          const endedAt = readCodexSessionEndMarker(
            workspacePath,
            hostSessionId,
          );
          if (endedAt === undefined || endedAt < startedAt) {
            writeHostObservation(
              workspacePath,
              hostSessionId,
              startedAt,
              observation,
            );
          }
        } finally {
          release();
        }
      }
    } catch {
      // Host diagnosis is advisory and cannot block session registration.
    }
  }
  // Resolve the socket up-front through the SAME transform `daemon run` applies
  // when it binds (resolveSocketPath falls back to a short /tmp socket when the
  // derived path exceeds the ~100-char Unix limit). Resolving here keeps the
  // spawner, the readiness poll, openSessionClient, and the persisted
  // `.local.md` socket all pointing at the actual bound socket — and stores the
  // REAL path so sibling hooks (end, deliver) read a socket that exists.
  const socket = resolveSocketPath(state.socket ?? paths.socket);
  const db = state.db ?? paths.db;
  const diagnostic = (message: string): void => {
    if (host === 'codex') writeCodexDiagnostic(`${message}\n`);
    else console.error(message);
  };
  // The state file helps sibling hooks find the daemon; failing to write it
  // must not stop this session from registering.
  const persistState = (next: LocalState): void => {
    try {
      writeLocalState(workspacePath, next);
    } catch (error) {
      diagnostic(
        `AgentMon: could not update .claude/agentmonitors.local.md: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const probe = await deadlineWait(probeDaemon(socket));
  if (probe.state === 'incompatible') {
    // No lifecycle write crosses daemon and CLI versions (002 §10.4).
    if (!background)
      diagnostic(
        `AgentMon: ${describeIncompatibleDaemon(socket, probe.protocol)}`,
      );
    return;
  }
  // A detached starter that finds its daemon already up settles its launch.
  if (probe.state === 'compatible' && background) recordDaemonServing(socket);
  if (probe.state === 'absent') {
    // Persisted values predate CLI bounds; omit unsupported values so the
    // daemon can boot with its default while leaving the saved setting intact.
    const reap = state.reapAfterMs;
    const target = resolveStartTarget(
      workspacePath,
      state,
      socket,
      'session-start',
    );
    if (!('workspacePath' in target)) return;
    if (reap !== undefined && target.reapAfterMs === undefined && !background)
      diagnostic(
        `AgentMon: ignoring persisted reap-after-ms ${String(reap)}; daemon will use its default.`,
      );
    if (host === 'codex' && !background) {
      // The host deadline cannot cover a daemon start. A detached child starts
      // or joins the daemon and registers; it cannot surface or claim a recap.
      const result = await startOrJoinDaemon(target, {
        detach: (launchId) => {
          spawnBackgroundRegistration(
            payload,
            startedAt ?? entryTime,
            launchId,
          );
        },
      });
      if (result.status !== 'pending' && result.status !== 'ready')
        diagnostic(`AgentMon: ${result.message}`);
      return;
    }
    // The detached Codex registration may wait as long as a starter would.
    const result = await startOrJoinDaemon(
      target,
      background
        ? {
            joinWaitMs: DAEMON_START_WAIT_MS,
            launchId: process.env[START_LAUNCH_ENV],
          }
        : {},
    );
    if (result.status !== 'ready') {
      if (host === 'codex') return;
      // Record that THIS lazy boot failed (issue #389 review finding 6) —
      // `hook deliver`'s always-on no-socket warning reads this back to tell
      // "the automated boot just failed, and will retry next session" from
      // "no session has ever started here at all" (see
      // `describeBootFailedNoSocketWarning` in `hook-deliver-warnings.ts`).
      // `socket`/`db` are NOT persisted here — only a successful boot earns
      // that (see the success path below).
      const latest = latestEnabledState(workspacePath);
      if (latest)
        persistState({
          ...latest,
          lastBootFailureAt: new Date().toISOString(),
        });
      diagnostic(`AgentMon: ${result.message}`);
      return;
    }
  }
  // persist the resolved paths for sibling hooks (deliver/end). A successful
  // boot supersedes any earlier failure marker — drop it (rather than
  // spreading a stale `state.lastBootFailureAt` forward) so the NEXT `hook
  // deliver` sees a clean, fully-booted workspace, not a leftover "the last
  // boot failed" note from a prior session (issue #389 review finding 6).
  const latest = latestEnabledState(workspacePath);
  if (!latest) {
    diagnostic(
      'AgentMon: monitoring was turned off during this session start; no session was registered.',
    );
    return;
  }
  const { lastBootFailureAt: _staleBootFailure, ...clearedState } = latest;
  persistState({ ...clearedState, socket, db });

  try {
    const open = async () => {
      const release =
        host === 'codex'
          ? await acquireLifecycleLock(workspacePath, hostSessionId)
          : undefined;
      try {
        if (host === 'codex' && startedAt !== undefined) {
          const endedAt = readCodexSessionEndMarker(
            workspacePath,
            hostSessionId,
          );
          if (endedAt !== undefined && endedAt >= startedAt) return undefined;
        }
        // Claude records which process hosts the session (002 §6.3). The
        // detector abstains to `unknown` unless the surface is verified.
        const hostProcess =
          host === 'claude'
            ? await deadlineWait(
                detectClaudeCodeHostProcess({
                  env: process.env,
                  selfPid: process.pid,
                }),
              )
            : undefined;
        return await deadlineWait(
          openSessionClient(
            {
              ...(host === 'codex'
                ? codexAdapter
                : claudeCodeAdapter
              ).createSessionInput({
                hostSessionId,
                workspacePath,
              }),
              ...(hostProcess ? { hostProcess } : {}),
              // The daemon reopens an ended session only for a registration
              // later than its end (002 §6.1).
              registeredAt: new Date(startedAt ?? entryTime),
            },
            socket,
          ),
        );
      } finally {
        release?.();
      }
    };
    // Detached children have their own bounded lock and IPC budget after readiness.
    const opened = background ? await runCodexHook(open) : await open();
    if (!opened) return;
    if (opened.endedAt !== undefined) {
      if (!background)
        diagnostic(
          `AgentMon: session ${opened.id} ended at ${opened.endedAt.toISOString()}, after this start; it was not reopened.`,
        );
      return;
    }

    if (background) return;

    // One-line success ack on STDERR (issue #420 P3). stdout is this
    // command's hook wire channel and MUST stay clean (it carries only the
    // post-compact recap JSON below, if any) — so a hand-wiring user who
    // needs to confirm the session registered gets it on stderr, which the
    // Claude Code host never reads. Silent success was a dead end that forced
    // a second `session list` just to tell it worked.
    diagnostic(
      `AgentMon: session ${opened.id} registered; daemon at ${socket}`,
    );

    // SessionStart is a context event, so this command ALSO surfaces the
    // post-compact recap — from the SAME stdin payload we already read.
    // The plugin runs `session start` as ONE hook command; a separately
    // chained `agentmonitors hook deliver` would see an already-consumed
    // stdin (one hook invocation = one stdin stream), parse `{}`, and
    // silently no-op. Reading once and delivering here is the fix. On a
    // fresh start nothing is pending → `flow.output` is null → nothing is
    // printed; on a compact-resume the unread events are recapped.
    //
    // This is a RESERVE → RENDER → WRITE → COMMIT sequence, never a direct
    // claim-then-render (issue #442, PR #442 round-16 review): the prior
    // code called `claimDeliveryClient` — the durable `first_notified_at`
    // mutation — BEFORE rendering or writing anything, then wrote via a bare,
    // un-awaited `process.stdout.write`. `process.stdout.write`'s synchronous
    // return value is only a backpressure signal; an async `EPIPE` arriving
    // after that call would durably claim the recap rows while emitting
    // nothing — the exact at-most-once loss window `hook deliver` closed for
    // its own transport (`reserveRenderAndCommitHookDelivery` /
    // `writeAndCommitHookDelivery`, `hook.ts`). `deliverSessionStartRecap`
    // (above) reuses that same shared flow (its `post-compact` branch needs
    // no per-event cap sizing, so it reserves the full unread set directly),
    // closing the identical window for the SessionStart recap: a write
    // failure releases the reservation instead of committing — no new claim
    // is applied and the recap cursor is not advanced. The reservation's
    // candidates come from the session's UNREAD events (not only
    // never-yet-claimed ones), so releasing does not force every row back to
    // `pending`: a row an earlier delivery already claimed stays claimed,
    // while a genuinely pending row remains pending. Either way every row
    // stays unread and is eligible to appear again on a future recap.
    //
    // stdout is the SessionStart hook's wire channel: it MUST contain only
    // this JSON. Do NOT add `console.log`/diagnostics to stdout in this
    // command — anything else here corrupts the hook output Claude reads.
    await deliverSessionStartRecap(opened.id, socket, (toWrite) =>
      writeStreamChunk(process.stdout, serializeHookOutput(toWrite, host)),
    );

    // A change made before a monitor's first observation becomes its baseline
    // and is never delivered, so return only once the baselines are recorded,
    // within a bound (002 §2.10). Codex's foreground deadline cannot cover it.
    if (host === 'claude') {
      const notice = await waitForBaselines(
        path.resolve(workspacePath),
        socket,
      );
      if (notice) diagnostic(notice);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (host === 'codex') writeCodexDiagnostic(`Error: ${message}\n`);
    else reportError(message, false);
  }
}

sessionCommand
  .command('start')
  .description(
    'Lazy-boot the project daemon (if needed) and register this session',
  )
  .addHelpText('after', stdinPayloadHelp('session start', 'SessionStart'))
  .action(() => runSessionStartAction());

/** Close the session identified by a host hook without affecting other hosts. */
export async function runSessionEndAction(
  host: 'claude' | 'codex' = 'claude',
): Promise<void> {
  const endedAt = Date.now();
  // The host session id is supplied in the same stdin contract as delivery.
  const payload = await deadlineWait(
    readHookPayload(host === 'codex' ? 500 : undefined),
  );
  if (host === 'codex' && payload.hook_event_name !== 'SessionEnd') return;
  const hostSessionId = payload.session_id;
  if (!hostSessionId) {
    if (host === 'claude')
      console.error(describeMissingSessionId('session end', 'ended'));
    return;
  }
  const workspacePath = hookWorkspacePath(host, payload);
  const release =
    host === 'codex'
      ? await acquireLifecycleLock(workspacePath, hostSessionId)
      : undefined;
  try {
    if (host === 'codex')
      writeCodexSessionEndMarker(workspacePath, hostSessionId, endedAt);
    const state = readLocalState(workspacePath);
    if (!state.enabled || !state.socket) return;
    const socket = resolveSocketPath(state.socket);
    // No lifecycle write crosses daemon and CLI versions (002 §10.4).
    if ((await deadlineWait(probeDaemon(socket))).state !== 'compatible')
      return;
    // `session end` runs from a SessionEnd hook and must be a quiet no-op even if
    // the daemon disappears between the availability check and the list/close
    // (a TOCTOU race, or a self-reap firing concurrently). Wrap the whole
    // resolve-id-then-close in try/catch so a vanished daemon never surfaces as
    // an unhandled hook error.
    try {
      const sessions = await deadlineWait(listSessionsClient(socket));
      const match = sessions.find((s) =>
        matchesHookSession(s, hostSessionId, host),
      );
      if (match) {
        // The daemon ignores an end older than the session's latest
        // registration, so a late end cannot close a resumed session.
        const closed = await deadlineWait(
          closeSessionClient(match.id, socket, new Date(endedAt)),
        );
        // One-line success ack on STDERR (issue #420 P3). This command has no
        // stdout wire output, but stderr keeps the symmetry with `session
        // start` and gives a hand-wiring user a durable signal that the session
        // deregistered. The Claude Code host never reads hook stderr.
        const message =
          closed.endedAt === undefined
            ? `AgentMon: session ${match.id} kept open: a later start registered it`
            : `AgentMon: session ${match.id} ended`;
        if (host === 'codex') writeCodexDiagnostic(`${message}\n`);
        else console.error(message);
      }
    } catch {
      // daemon went away mid-deregister — the idle reaper is the backstop; no-op.
    }
  } finally {
    release?.();
  }
}

sessionCommand
  .command('end')
  .description('Deregister this session (lets the idle daemon reap itself)')
  .addHelpText('after', stdinPayloadHelp('session end', 'SessionEnd'))
  .action(() => runSessionEndAction());
