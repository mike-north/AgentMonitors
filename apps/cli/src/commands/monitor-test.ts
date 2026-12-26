import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { readFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';
import { Command, Option } from 'commander';
import {
  forecastCronCadence,
  parseMonitor,
  resolveMonitorCadenceForSource,
  SourceRegistry,
  validateWatchScope,
  type MonitorExplainReport,
  type ObservationHistoryRecord,
  type MonitorExplainStageId,
  type MonitorExplainStageStatus,
  type ObservationContext,
  type ObservationExecution,
  type ObservationResult,
  type ObservationSource,
  type Observation,
} from '@agentmonitors/core';
import { registerCoreSources } from '../sources.js';
import {
  isMaterializationRetrySummary,
  normalizeRetrySummary,
  retryRecordLines,
} from '../retry-diagnostics.js';
import { reportError } from '../output.js';
import {
  collectIntegerOption,
  type IntegerOptionInput,
  parseIntegerOptions,
} from '../integer-option.js';
import { resolveMonitorFile } from '../validation.js';
import { watchTargetWarning } from '../monitor-check.js';
import { workspaceForMonitorsPath } from '../enable-notice.js';
import { appendErrorHints } from '../command-hints.js';
import { monitorRetryCommand } from './monitor-retry.js';
import { renderToon, resolveFormat } from '../toon-format.js';
import {
  DaemonConnectionError,
  DaemonUnsupportedRequestError,
} from '../daemon-ipc.js';
import { resolveManualDaemonSocketPath } from '../manual-daemon.js';
import { readLocalState } from '../local-state.js';
import { resolveWorkspaceDbPath } from '../workspace-db-path.js';
import {
  explainMonitorClient,
  explainMonitorInProcess,
  listObservationHistoryClient,
  listObservationHistoryInProcess,
  UnconfirmedWorkspaceScopeError,
} from '../runtime-client.js';
import {
  defaultMonitorsDir,
  findWorkspaceRoot,
} from '../workspace-resolution.js';

/**
 * Banner shown when `monitor explain` / `monitor history` fall back to reading
 * the persisted SQLite store because no daemon is reachable. Issue #150.
 */
const NO_DAEMON_BANNER =
  'No daemon running — showing persisted state from the last tick.';

/**
 * Actionable remediation shown when the daemon is down AND there is genuinely
 * nothing persisted to read (no DB rows for the monitor), for a workspace that
 * IS enabled (issue #374) — so the socket that was actually probed really was
 * this workspace's own resolved socket, and "for this workspace" is accurate.
 * Replaces the raw Node `connect ENOENT …` error, which gave the author no
 * next step. Issue #150, PM decision (b)(i).
 */
const NO_DAEMON_REMEDIATION_WORKSPACE =
  'No daemon running for this workspace and no persisted state to show. Start it with `agentmonitors daemon run` (or it starts automatically when a Claude Code session opens); if the daemon you want lives at a different socket, point at it with `--socket <path>`. Or use `agentmonitors monitor test <path>` for a one-shot check.';

/**
 * Same actionable remediation as {@link NO_DAEMON_REMEDIATION_WORKSPACE}, for
 * when the workspace is NOT enabled — `resolveManualDaemonSocketPath` never
 * derived a workspace-scoped socket, so the probe actually used the bare
 * global default. "No daemon running for this workspace" would overclaim
 * workspace scoping that never happened; this wording says only what's true
 * in that case (issue #374 review follow-up).
 */
const NO_DAEMON_REMEDIATION_DEFAULT =
  'No daemon running at the default socket and no persisted state to show. Start it with `agentmonitors daemon run`, enable this workspace so its socket is auto-discovered (`agentmonitors init --enable-only`), or point at the daemon you want with `--socket <path>`. Or use `agentmonitors monitor test <path>` for a one-shot check.';

/**
 * Pick the accurate no-daemon remediation message. `workspaceEnabled` should
 * be the same {@link readLocalState}`.enabled` value used to resolve the
 * socket for this invocation — see {@link resolveManualDaemonSocketPath},
 * which only derives a workspace-scoped socket when the workspace is enabled.
 */
function noDaemonRemediation(workspaceEnabled: boolean): string {
  return workspaceEnabled
    ? NO_DAEMON_REMEDIATION_WORKSPACE
    : NO_DAEMON_REMEDIATION_DEFAULT;
}

export const monitorTestCommand = new Command('monitor').description(
  'Monitor utilities',
);

const EXPLAIN_STAGE_LABELS: Record<MonitorExplainStageId, string> = {
  definition: 'Definition',
  scheduling: 'Scheduling',
  observation: 'Observation',
  notify: 'Notify state',
  materialization: 'Materialization',
  delivery: 'Projection and delivery',
};

function statusGlyph(status: MonitorExplainStageStatus): string {
  if (status === 'ok') return '✓';
  if (status === 'pending') return '⏳';
  // A healthy/idle stage (e.g. the watched target genuinely hasn't changed,
  // issue #94) is rendered distinctly from both delivered (✓) and failure (✗).
  if (status === 'healthy') return '○';
  return '✗';
}

/**
 * Render legacy error text without allowing terminal commands, line injection
 * or unbounded headlines. This mirrors core's private explain display policy
 * (runtime/service.ts); persisted/structured audit data remains untouched.
 */
function displayObservationError(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = stripVTControlCharacters(value)
    // eslint-disable-next-line no-control-regex -- Remove literal terminal control bytes from legacy diagnostics.
    .replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const points = Array.from(line);
  return points.length > 512
    ? `${points.slice(0, 509).join('')}...`
    : line || undefined;
}

/**
 * A reader that stops early (`monitor test … | head`) closes the pipe, and the
 * next write fails asynchronously with `EPIPE`. Drop that output instead of
 * crashing; the dry-run still finishes, so a source child is not orphaned.
 */
function ignoreClosedPipe(error: NodeJS.ErrnoException): void {
  if (error.code !== 'EPIPE') throw error;
}

/** History's human view includes the failure reason already present in its audit row. */
function formatHistoryText(record: ObservationHistoryRecord): string {
  const error =
    record.result === 'errored'
      ? displayObservationError(record.observationData['error'])
      : undefined;
  return `${record.createdAt.toISOString()}  ${record.result.padEnd(10)}  ${record.monitorId}  (${record.sourceName})${error ? `  ${error}` : ''}`;
}

function printExplainText(report: MonitorExplainReport): void {
  console.log(`Monitor ${report.monitorId}`);
  for (const stage of report.stages) {
    console.log(`${statusGlyph(stage.status)} ${stage.label}: ${stage.reason}`);
  }
  // An existing report summary is authoritative, even when explicitly empty.
  // Partial legacy reports can retain known stage metadata while omitting that
  // field; choose a local text source without changing structured omission.
  let retries = report.materializationRetries;
  if (retries === undefined) {
    const details = report.stages.find(
      (stage) => stage.id === 'materialization',
    )?.details;
    if (isMaterializationRetrySummary(details)) {
      retries = normalizeRetrySummary(details);
    }
  }
  for (const line of retryRecordLines(retries)) {
    console.log(line);
  }
  console.log(
    `Verdict: ${report.verdict.status} at ${EXPLAIN_STAGE_LABELS[report.verdict.stage]} - ${report.verdict.reason}`,
  );
}

/** How a cron-scheduled monitor's cadence evaluates right now (005 §6). */
interface ScheduleReport {
  cron: string;
  timezone: string;
  dueNow: boolean;
  nextFireAt: string | null;
}

/**
 * A `schedule` source observes whenever it is called; the cron decides when the
 * runtime calls it. Evaluate that here so a dry-run cannot claim a fire that the
 * daemon would not produce. Undefined for every other monitor.
 */
function scheduleReport(
  frontmatter: Parameters<typeof resolveMonitorCadenceForSource>[0],
  source: ObservationSource,
): ScheduleReport | undefined {
  if (source.name !== 'schedule') return undefined;
  const cadence = resolveMonitorCadenceForSource(frontmatter, source);
  if (cadence.kind !== 'cron') return undefined;
  const { dueNow, nextFireAt } = forecastCronCadence(cadence, new Date());
  return {
    cron: cadence.cron,
    timezone: cadence.timezone,
    dueNow,
    nextFireAt: nextFireAt?.toISOString() ?? null,
  };
}

function printSchedule(schedule: ScheduleReport): void {
  console.log(`\nCron: ${schedule.cron}`);
  console.log(`Timezone: ${schedule.timezone}`);
  console.log(
    `Next fire: ${schedule.nextFireAt ?? 'none in the next five years'}`,
  );
  console.log(`Due now: ${schedule.dueNow ? 'yes' : 'no'}\n`);
}

/** Format observations as JSON output. */
function printJsonResult(
  monitorName: string,
  sourceName: string,
  baseline: boolean,
  observations: Observation[],
  warnings: string[] = [],
  execution?: ObservationExecution,
  error?: string,
  schedule?: ScheduleReport,
): void {
  console.log(
    JSON.stringify(
      {
        monitor: monitorName,
        source: sourceName,
        baseline,
        ...(schedule ? { schedule } : {}),
        observations: observations.map((o) => ({
          title: o.title,
          snapshot: o.snapshot,
        })),
        // Only present non-empty warnings so unaffected monitors keep a clean
        // JSON shape; consumers treat absence as "no warnings".
        ...(warnings.length > 0 ? { warnings } : {}),
        ...(execution ? { execution } : {}),
        ...(error !== undefined ? { error } : {}),
      },
      null,
      2,
    ),
  );
}

/**
 * Print non-fatal source warnings (003 §4.2, issue #219) to stderr so a `monitor
 * test` dry-run surfaces likely misconfigurations (e.g. json-diff on an HTML
 * page) without masking them as success. Text output only; JSON callers embed
 * warnings in the payload.
 */
function printWarnings(warnings: string[] | undefined): void {
  if (!warnings) return;
  for (const warning of warnings) {
    console.error(`Warning: ${warning}`);
  }
}

/**
 * Show what a one-shot execution produced (005 `monitor test`). Command output
 * is untrusted, so terminal control sequences are removed before printing.
 */
function printExecution(execution: ObservationExecution): void {
  console.log(
    execution.exitCode === undefined
      ? `\nBaseline run: ${displayObservationError(execution.error) ?? 'no result'}`
      : `\nBaseline run: exit status ${String(execution.exitCode)}`,
  );
  if (execution.exitCode !== 0 && !execution.failed) {
    console.log(
      '  A non-zero exit is data under the exit-code strategy, not a failure.',
    );
  }
  for (const [label, excerpt] of [
    ['stdout', execution.stdoutExcerpt],
    ['stderr', execution.stderrExcerpt],
  ] as const) {
    const text = stripVTControlCharacters(excerpt)
      // eslint-disable-next-line no-control-regex -- Remove literal terminal control bytes from command output.
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, ' ')
      .trimEnd();
    console.log(
      text
        ? `  ${label}:\n${text.replace(/^/gmu, '    ')}`
        : `  ${label}: (empty)`,
    );
  }
}

/** Report a failed execution and mark the dry-run unsuccessful. */
function reportExecutionFailure(
  monitorName: string,
  sourceName: string,
  result: ObservationResult,
  execution: ObservationExecution,
  json: boolean,
  targetWarnings: string[],
): void {
  const reason =
    execution.exitCode === undefined
      ? (execution.error ?? 'no result')
      : `exit status ${String(execution.exitCode)}`;
  const message = `Command failed (${reason}). Fix watch.command before relying on this monitor.`;
  if (json) {
    printJsonResult(
      monitorName,
      sourceName,
      false,
      result.observations,
      [...targetWarnings, ...(result.warnings ?? [])],
      execution,
      message,
    );
  } else {
    printExecution(execution);
    console.error(`Error: ${message}`);
  }
  process.exitCode = 1;
}

/** Print observations in human-readable text format. */
function printTextObservations(observations: Observation[]): void {
  console.log(`${String(observations.length)} observation(s):\n`);
  for (const obs of observations) {
    console.log(`  Title: ${obs.title}`);
    console.log(`  Snapshot: ${JSON.stringify(obs.snapshot, null, 2)}`);
    console.log('');
  }
}

const SOURCE_TEST_MESSAGES: Record<string, string[]> = {
  'file-fingerprint': [
    'In production, the agent process keeps running between observations, so file changes are detected across polls.',
    'This test command verifies that the source can read and fingerprint your files successfully.',
  ],
  'api-poll': [
    'In production, the agent process keeps running between observations, so API response changes are detected across polls.',
    'This test command verifies that the source can reach your API endpoint successfully.',
  ],
};

const DEFAULT_TEST_MESSAGES = [
  'In production, the agent process keeps running between observations, so changes are detected across polls.',
  'This test command verifies that the source is configured correctly.',
];

export function createFollowupObservationContext(
  context: ObservationContext,
): ObservationContext {
  return {
    now: new Date(),
    previousState: context.previousState,
    ...(context.workspacePath !== undefined
      ? { workspacePath: context.workspacePath }
      : {}),
  };
}

/**
 * Resolve the project config root for a MONITOR.md path. Project monitors live
 * under `<root>/.claude/monitors/...` or `<root>/.codex/monitors/...`; source
 * dry-runs need that root so relative file globs do not depend on process cwd.
 */
type ConfigRootPathApi = Pick<typeof path, 'dirname' | 'resolve' | 'sep'>;

export function configRootForMonitorFile(
  filePath: string,
  pathApi: ConfigRootPathApi = path,
): string {
  const resolvedPath = pathApi.resolve(filePath);
  const segments = resolvedPath.split(pathApi.sep);
  let configDirIndex = -1;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index];
    if (segment === '.claude' || segment === '.codex') {
      configDirIndex = index;
      break;
    }
  }
  if (configDirIndex > 0) {
    // Build the concrete `.claude`/`.codex` directory and ask the path module
    // for its parent. Joining only the parent segments turns `C:\` into `C:`
    // on Windows drive-root projects, which is not an absolute Node path.
    return pathApi.dirname(
      segments.slice(0, configDirIndex + 1).join(pathApi.sep),
    );
  }
  return pathApi.dirname(resolvedPath);
}

/**
 * Render the configured `watch.globs` value for the no-files-matched message
 * so an author can tell "bad glob" from "no changes" without opening
 * MONITOR.md (issue #377). Returns undefined for sources/configs where
 * `globs` isn't a recognizable string/string[] shape — the message degrades
 * gracefully rather than guessing.
 */
function formatGlobsForMessage(
  watchConfig: Record<string, unknown>,
): string | undefined {
  const raw = watchConfig['globs'];
  if (typeof raw === 'string') return raw;
  if (
    Array.isArray(raw) &&
    raw.every((g): g is string => typeof g === 'string')
  ) {
    return raw.join(', ');
  }
  return undefined;
}

function reportNoFilesMatched(
  monitorName: string,
  sourceName: string,
  workspacePath: string,
  json: boolean,
  globsDescription: string | undefined,
  targetWarnings: string[],
): void {
  const globsPart =
    globsDescription !== undefined ? ` (globs: ${globsDescription})` : '';
  const message = `No files matched this monitor's globs${globsPart}. Check watch.globs and watch.cwd relative to workspace: ${workspacePath}`;
  if (json) {
    console.log(
      JSON.stringify(
        {
          monitor: monitorName,
          source: sourceName,
          baseline: false,
          outcome: 'no-files-matched' satisfies ObservationResult['outcome'],
          observations: [],
          ...(targetWarnings.length > 0 ? { warnings: targetWarnings } : {}),
          error: message,
        },
        null,
        2,
      ),
    );
  } else {
    console.error(`Error: ${message}`);
  }
  process.exitCode = 1;
}

/**
 * For api-poll sources, extract and print the HTTP status and response body size
 * from the baseline state so authors can immediately spot bad URLs (e.g. a 404
 * or an error body) that would silently baseline as "success". Issue #153.
 */
function printApiPollBaselineSummary(
  baselineState: unknown,
  scope: Record<string, unknown>,
  json: boolean,
): void {
  if (json) return; // JSON output is handled by the caller via printJsonResult
  if (
    baselineState === null ||
    typeof baselineState !== 'object' ||
    Array.isArray(baselineState)
  )
    return;
  const state = baselineState as Record<string, unknown>;
  const status = typeof state['status'] === 'number' ? state['status'] : null;
  const body = typeof state['body'] === 'string' ? state['body'] : null;
  if (status === null) return;
  // Use Buffer.byteLength for the UTF-8 byte count, not body.length (which is
  // UTF-16 code units and would undercount multi-byte characters). Issue #153.
  // The `status-code` strategy never reads the body (003 §4.2), so the empty
  // string in its state is not a measured size.
  const detection = scope['change-detection'] as
    | { strategy?: unknown }
    | undefined;
  const sizeStr =
    body !== null && detection?.strategy !== 'status-code'
      ? ` (${String(Buffer.byteLength(body, 'utf8'))} bytes)`
      : '';
  console.log(`  HTTP ${String(status)}${sizeStr}`);
}

/** Handle the baseline-then-detect flow for stateful sources. */
async function handleStatefulSource(
  source: ObservationSource,
  scope: Record<string, unknown>,
  monitorName: string,
  json: boolean,
  context: ObservationContext,
  baselineExecution?: ObservationExecution,
  targetWarnings: string[] = [],
): Promise<void> {
  if (!json) {
    if (baselineExecution) printExecution(baselineExecution);
    console.log(
      `\nBaseline established. The "${source.name}" source requires a prior baseline before it can detect changes.`,
    );
    // For api-poll, show the HTTP status and response size from the baseline
    // so authors can spot bad URLs before they silently baseline on error
    // responses. Issue #153 (item 5).
    if (source.name === 'api-poll') {
      printApiPollBaselineSummary(context.previousState, scope, json);
    }
    console.log(
      'Running a second observation to demonstrate change detection...\n',
    );
  }

  await setTimeout(100);
  const secondResult = await source.observe(
    scope,
    createFollowupObservationContext(context),
  );
  const secondObservations = secondResult.observations;

  if (secondResult.execution?.failed) {
    if (!json) console.log('The second run failed:');
    reportExecutionFailure(
      monitorName,
      source.name,
      secondResult,
      secondResult.execution,
      json,
      targetWarnings,
    );
    return;
  }

  if (json) {
    printJsonResult(
      monitorName,
      source.name,
      true,
      secondObservations,
      [...targetWarnings, ...(secondResult.warnings ?? [])],
      baselineExecution,
    );
    return;
  }

  // Surface non-fatal source warnings (e.g. json-diff against a non-JSON body,
  // issue #219) before the change-detection summary so the author sees them.
  printWarnings(secondResult.warnings);

  if (secondObservations.length > 0) {
    printTextObservations(secondObservations);
    return;
  }

  console.log(
    'No changes detected since baseline. This is expected — both observations happened within the same command invocation.',
  );
  const messages = SOURCE_TEST_MESSAGES[source.name] ?? DEFAULT_TEST_MESSAGES;
  for (const msg of messages) {
    console.log(`\n${msg}`);
  }
}

monitorTestCommand
  .command('test')
  .description('Dry-run a monitor observation source')
  .argument('<path>', "Path to a monitor's folder or its MONITOR.md file")
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .option(
    '--ignore-schedule',
    'For a cron schedule that is not due, run the source anyway to preview its output',
  )
  .action(
    async (
      pathArg: string,
      options: { format: string; ignoreSchedule?: boolean },
    ) => {
      process.stdout.on('error', ignoreClosedPipe);
      process.stderr.on('error', ignoreClosedPipe);
      const json = options.format === 'json';

      const filePath = resolveMonitorFile(pathArg, json);
      if (filePath === undefined) return;

      let content: string;
      try {
        content = readFileSync(filePath, 'utf-8');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        reportError(`Cannot read monitor file: ${msg}`, json);
        return;
      }

      // Resolve before deriving the monitor id from the parent folder name: a
      // relative `.` or bare `MONITOR.md` run from inside the monitor's folder
      // would otherwise yield the id "." (issue #800).
      const result = parseMonitor(content, path.resolve(filePath));

      if (!result.ok) {
        reportError(`Parse error: ${result.error}`, json);
        return;
      }

      const registry = new SourceRegistry();
      registerCoreSources(registry);

      const source = registry.get(result.monitor.frontmatter.watch.type);
      if (!source) {
        reportError(
          `watch.type: Unknown source "${result.monitor.frontmatter.watch.type}". Available: ${registry.names().join(', ')}`,
          json,
        );
        return;
      }

      const monitorName = result.monitor.displayName;

      // Extract per-source config (watch block minus `type`)
      const { type: _type, ...monitorWatchConfig } =
        result.monitor.frontmatter.watch;

      // Reject an invalid scope (e.g. a non-IANA schedule `timezone`, issue #297)
      // with the SAME actionable diagnosis `validate` and `watch declare` give
      // (`validateWatchScope` is the shared core helper, 005 §14.4) instead of
      // letting a one-shot dry-run silently echo back a bad value or crash deep
      // inside source-specific logic.
      const scopeErrors = validateWatchScope(
        monitorWatchConfig,
        source.scopeSchema,
        source.name,
      );
      if (scopeErrors.length > 0) {
        reportError(`Invalid watch config: ${scopeErrors.join('; ')}`, json);
        return;
      }

      if (!json) {
        console.log(
          `Testing monitor "${monitorName}" (source: ${source.name})...`,
        );
      }

      // Outside the `try` so a failed observation still reports them in JSON.
      let targetWarnings: string[] = [];
      try {
        const schedule = scheduleReport(result.monitor.frontmatter, source);
        if (schedule) {
          if (!json) printSchedule(schedule);
          if (!schedule.dueNow && !options.ignoreSchedule) {
            if (json) {
              printJsonResult(
                monitorName,
                source.name,
                false,
                [],
                [],
                undefined,
                undefined,
                schedule,
              );
            } else {
              console.log(
                'No observation: this monitor fires only in a minute that its cron matches.',
              );
            }
            return;
          }
          if (!schedule.dueNow && !json) {
            console.log(
              '--ignore-schedule: previewing the source output. The daemon would not fire now.',
            );
          }
        }

        const workspacePath = configRootForMonitorFile(filePath);
        let context: ObservationContext = { now: new Date(), workspacePath };
        // incoming-changes only: a file-fingerprint dry-run already fails on a
        // zero-match scope. Printed first so a later failure cannot hide it.
        const pathsWarning =
          source.name === 'incoming-changes'
            ? await watchTargetWarning(
                result.monitor.frontmatter.watch,
                // As `validate`: user-level monitors have no project to match in.
                workspaceForMonitorsPath(filePath),
              )
            : undefined;
        targetWarnings = pathsWarning === undefined ? [] : [pathsWarning];
        if (!json) printWarnings(targetWarnings);
        const firstResult = await source.observe(monitorWatchConfig, context);
        const observations = firstResult.observations;
        context = {
          now: new Date(),
          previousState: firstResult.nextState,
          workspacePath,
        };

        if (firstResult.outcome === 'no-files-matched') {
          // A zero-match scope is an authoring diagnostic, not a valid baseline;
          // stop here so text and JSON output cannot imply quiet success.
          reportNoFilesMatched(
            monitorName,
            source.name,
            workspacePath,
            json,
            formatGlobsForMessage(monitorWatchConfig),
            targetWarnings,
          );
        } else if (firstResult.execution?.failed) {
          reportExecutionFailure(
            monitorName,
            source.name,
            firstResult,
            firstResult.execution,
            json,
            targetWarnings,
          );
        } else if (observations.length === 0 && source.stateful) {
          // State is source-owned and may be a primitive. Only nullish absence
          // disproves an initial baseline; scope diagnostics take precedence above.
          if (
            firstResult.nextState === undefined ||
            firstResult.nextState === null
          ) {
            throw new Error(
              `Stateful source "${source.name}" returned no baseline state.`,
            );
          }
          await handleStatefulSource(
            source,
            monitorWatchConfig,
            monitorName,
            json,
            context,
            firstResult.execution,
            targetWarnings,
          );
        } else if (json) {
          printJsonResult(
            monitorName,
            source.name,
            false,
            observations,
            [...targetWarnings, ...(firstResult.warnings ?? [])],
            undefined,
            undefined,
            schedule,
          );
        } else if (observations.length === 0) {
          printWarnings(firstResult.warnings);
          console.log('No observations produced.');
        } else {
          printWarnings(firstResult.warnings);
          printTextObservations(observations);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Text output already printed them.
        reportError(
          `Observation failed: ${message}`,
          json,
          json && targetWarnings.length > 0 ? targetWarnings : undefined,
        );
      }
    },
  );

monitorTestCommand
  .command('explain')
  .description("Explain where a monitor's signal currently stops")
  .argument('<monitorId>', 'Monitor id to diagnose')
  .option(
    '--dir <path>',
    'Directory containing monitor definitions (default: .claude/monitors)',
  )
  .option('--workspace <path>', 'Workspace path used by the daemon')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option(
    '--history-limit <n>',
    'Observation history rows to include',
    collectIntegerOption,
    '10',
  )
  .option(
    '--event-limit <n>',
    'Materialized event rows to include',
    collectIntegerOption,
    '10',
  )
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['toon', 'json', 'text'])

      .default(undefined, 'auto (toon for agents, text for humans)'),
  )
  .action(
    async (
      monitorId: string,
      options: {
        dir?: string;
        workspace?: string;
        socket?: string;
        historyLimit: IntegerOptionInput;
        eventLimit: IntegerOptionInput;
        format: string | undefined;
      },
    ) => {
      const format = resolveFormat(options.format);
      const json = format === 'json';
      const toon = format === 'toon';
      // Query limits are CLI policy, checked before local-state reads or IPC.
      // Both online and persisted-state paths must receive the same exact cap.
      const limits = parseIntegerOptions({
        historyLimit: {
          flag: '--history-limit',
          raw: options.historyLimit,
          min: 1,
          max: 1000,
        },
        eventLimit: {
          flag: '--event-limit',
          raw: options.eventLimit,
          min: 1,
          max: 1000,
        },
      });
      if (!limits.ok) {
        reportError(limits.message, json);
        return;
      }
      const { historyLimit, eventLimit } = limits.values;
      const monitorsDir = path.resolve(
        options.dir ?? defaultMonitorsDir(options.workspace),
      );
      const workspacePath = path.resolve(
        options.workspace ?? findWorkspaceRoot(),
      );
      // Auto-discover the SAME per-workspace socket `doctor`/`daemon
      // status`/`session open` use (issue #374) — previously this fell back to
      // the bare global default, so a live daemon booted for this workspace
      // (e.g. by a Claude Code session) was invisible to `monitor explain`
      // unless `--socket` was passed explicitly.
      const socketPath = resolveManualDaemonSocketPath(
        options.socket,
        workspacePath,
      );
      try {
        const report = await explainMonitorClient(
          {
            monitorId,
            monitorsDir,
            workspacePath,
            historyLimit,
            eventLimit,
          },
          socketPath,
        );

        if (json) {
          console.log(JSON.stringify(report, null, 2));
          return;
        }
        if (toon) {
          console.log(renderToon(report));
          return;
        }
        printExplainText(report);
      } catch (err) {
        if (err instanceof DaemonUnsupportedRequestError) {
          reportError(new UnconfirmedWorkspaceScopeError().message, json);
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (!(err instanceof DaemonConnectionError)) {
          reportError(`Explain failed: ${message}`, json);
          return;
        }
        // Once the request is sent, the local database cannot substitute for
        // the store served by the selected daemon.
        if (err.requestSent) {
          reportError(
            `The selected daemon did not reply after the request was sent. ${message}`,
            json,
          );
          return;
        }
        // The daemon is unreachable. A read-only diagnosis tool must not require
        // a live daemon: read the persisted SQLite store in-process and run the
        // SAME explain the daemon would (issue #150, PM decision (a)). This gives
        // the real per-stage diagnosis from the last tick — NOT a false
        // "✗ Scheduling: failure" for a monitor that actually fired. Reads the
        // SAME workspace-resolved db `doctor` reads (issue #374) — not the bare
        // global default — so this fallback agrees with what `doctor` diagnoses.
        //
        // Read local state once and thread it through (mirrors doctor.ts) —
        // `resolveManualDaemonSocketPath` above already read it once to resolve
        // the socket; reading it again here (rather than letting
        // `resolveWorkspaceDbPath` do its own internal read) avoids a second,
        // uncoordinated parse of `.claude/agentmonitors.local.md`, and its
        // `enabled` flag also tells us whether the socket resolved above was
        // truly workspace-scoped (used below to pick the remediation message).
        const state = readLocalState(workspacePath);
        const report = await explainMonitorInProcess(
          {
            monitorId,
            monitorsDir,
            workspacePath,
            historyLimit,
            eventLimit,
          },
          resolveWorkspaceDbPath(workspacePath, state),
        );

        // Decide how to surface the in-process report based on what it contains.
        //
        // Three cases:
        //
        // (A) Definition stage is not 'ok' (parse error, monitor not found,
        //     duplicate ID, unknown source, …), OR any stage reports a genuine
        //     'failure' computed from the current definition (issue #297: an
        //     invalid schedule timezone renders an 'observation'-stage failure
        //     computed purely in-memory — explainMonitor MUST NOT mutate state,
        //     so no observation_history row backs it, yet it is real actionable
        //     content, not "nothing has ever ticked"). The report carries the
        //     exact failure the author needs and may also contain retained
        //     retry metadata. Show it WITHOUT the no-daemon banner: its primary
        //     diagnosis comes from the current definition, even when persisted
        //     retry work accompanies that failure. Exit 0 (mirrors the
        //     live-daemon path).
        //
        //     IMPORTANT: this is NOT "any stage is 'failure'" — a never-ticked
        //     monitor's 'observation' stage is ALSO reported 'failure' ("No
        //     observation history has been recorded for this monitor.") and
        //     that case belongs in (C), not (A). The distinguishing signal is
        //     the ABSENCE of a 'scheduling' stage: explainMonitor() always
        //     pushes one once it starts computing due/nextDueAt, so a report
        //     missing it can only be the #297 early-return (schedule.error hit
        //     before scheduling could be evaluated at all).
        //
        // (B) Definition stage is 'ok', a 'scheduling' stage IS present, AND
        //     there IS persisted state (observation history, materialized
        //     events, or retained retries). Show this persisted diagnosis
        //     WITH the no-daemon banner so the author knows it came from the
        //     store, not a live daemon. Exit 0.
        //
        // (C) Definition stage is 'ok', a 'scheduling' stage IS present, AND
        //     nothing is retained (no observations, events, or retries). The
        //     daemon is down and has no persisted work to explain. Show the
        //     actionable remediation line (issue #150, PM decision (b)(i)) — not a raw
        //     ENOENT. Exit 1.
        //     NOTE: a definition-failure (or #297-style unschedulable) report
        //     must never be replaced by the remediation message; those reach
        //     case (A).
        const definitionStage = report.stages.find(
          (stage) => stage.id === 'definition',
        );
        const definitionOk = definitionStage?.status === 'ok';
        const hasPersistedState =
          report.observations.length > 0 ||
          report.events.length > 0 ||
          (report.materializationRetries?.records.length ?? 0) > 0;
        const isUnschedulable = !report.stages.some(
          (stage) => stage.id === 'scheduling',
        );

        if (!definitionOk || isUnschedulable) {
          // Case (A): definition failure, or the #297 unschedulable early
          // return (definition ok, but scheduling itself never ran) — show
          // report, no banner.
          if (json) {
            console.log(JSON.stringify(report, null, 2));
            return;
          }
          if (toon) {
            console.log(renderToon(report));
            return;
          }
          printExplainText(report);
          return;
        }

        if (!hasPersistedState) {
          // Case (C): definition ok, nothing persisted — remediation only.
          reportError(noDaemonRemediation(state.enabled), json);
          return;
        }

        // Case (B): definition ok, persisted state exists — show report + banner.
        if (json) {
          // Preserve the full report and annotate that it came from the
          // persisted-state fallback (the daemon was not reached).
          console.log(
            JSON.stringify({ notice: NO_DAEMON_BANNER, ...report }, null, 2),
          );
          return;
        }
        if (toon) {
          // Annotate the TOON report with the no-daemon notice in the same way
          // the JSON path does — spread notice into the encoded object.
          console.log(renderToon({ notice: NO_DAEMON_BANNER, ...report }));
          return;
        }
        console.log(NO_DAEMON_BANNER);
        printExplainText(report);
      }
    },
  );

const monitorHistoryCommand = monitorTestCommand
  .command('history')
  .description(
    'Show recent observation outcomes per tick (triggered / suppressed / no-change / no-files-matched / errored / rebaselined)',
  )
  .argument('[monitorId]', 'Filter to a single monitor id')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option(
    '--workspace <path>',
    'Scope history to one workspace (the same monitor id can exist in several)',
  )
  .option('--limit <n>', 'Maximum rows to return', collectIntegerOption, '50')
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['toon', 'json', 'text'])

      .default(undefined, 'auto (toon for agents, text for humans)'),
  )
  .action(
    async (
      monitorId: string | undefined,
      options: {
        socket?: string;
        workspace?: string;
        limit: IntegerOptionInput;
        format: string | undefined;
      },
    ) => {
      const format = resolveFormat(options.format);
      const json = format === 'json';
      const toon = format === 'toon';
      // Reject malformed limits before socket discovery or offline DB access.
      const parsedLimit = parseIntegerOptions({
        limit: { flag: '--limit', raw: options.limit, min: 1, max: 1000 },
      });
      if (!parsedLimit.ok) {
        reportError(parsedLimit.message, json);
        return;
      }
      const { limit } = parsedLimit.values;
      const query = {
        ...(monitorId ? { monitorId } : {}),
        // Opt-in workspace scoping (issue #345 / #307). Omitted → list across
        // all workspaces (a global audit tail); provided → only this workspace's
        // ticks, so a reused monitor id can't mix another project's history in.
        ...(options.workspace
          ? { workspacePath: path.resolve(options.workspace) }
          : {}),
        limit,
      };
      // Auto-discover the SAME per-workspace socket `doctor`/`daemon
      // status`/`session open` use (issue #374) — previously this fell back to
      // the bare global default, so a live daemon booted for this workspace
      // was invisible to `monitor history` unless `--socket` was passed
      // explicitly. Reuses `--workspace` (defaulting to cwd, same as
      // `doctor`'s default) when given — the workspace whose history you asked
      // for is also the daemon you want to reach.
      const socketWorkspace = path.resolve(
        options.workspace ?? findWorkspaceRoot(),
      );
      const socketPath = resolveManualDaemonSocketPath(
        options.socket,
        socketWorkspace,
      );
      try {
        const records = await listObservationHistoryClient(query, socketPath);

        if (json) {
          console.log(JSON.stringify(records, null, 2));
          return;
        }
        if (toon) {
          console.log(renderToon(records));
          return;
        }
        // text format
        if (records.length === 0) {
          console.log('No observation history.');
          return;
        }
        for (const record of records) {
          console.log(formatHistoryText(record));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        // Only fall back to the in-process DB read when the daemon was genuinely
        // unreachable. A daemon-side application error must surface verbatim
        // (mirrors `monitor explain`; the #94/#98 distinction must hold).
        if (!(err instanceof DaemonConnectionError)) {
          reportError(`History failed: ${message}`, json);
          return;
        }
        // The daemon is unreachable. Read observation history directly from the
        // persisted SQLite store in-process (issue #150, PM decision (a)) —
        // history is read-only durable state and shouldn't need a live daemon.
        // Reads the SAME workspace-resolved db `doctor` reads (issue #374) —
        // not the bare global default — so this fallback agrees with `doctor`.
        //
        // Read local state once and thread it through (mirrors doctor.ts) —
        // avoids a second, uncoordinated read of
        // `.claude/agentmonitors.local.md` alongside the one
        // `resolveManualDaemonSocketPath` already did above, and its `enabled`
        // flag tells us whether that socket resolution was truly
        // workspace-scoped (used below to pick the remediation message).
        const state = readLocalState(socketWorkspace);
        const records = listObservationHistoryInProcess(
          query,
          resolveWorkspaceDbPath(socketWorkspace, state),
          socketWorkspace,
        );
        if (records.length === 0) {
          // Daemon down AND nothing persisted → actionable remediation, not a
          // raw ENOENT (issue #150, PM decision (b)(i)).
          reportError(noDaemonRemediation(state.enabled), json);
          return;
        }
        if (json) {
          console.log(JSON.stringify(records, null, 2));
          return;
        }
        if (toon) {
          // Print the no-daemon banner first (as in text mode) so the author
          // knows the data came from persisted store, then the TOON payload.
          console.log(NO_DAEMON_BANNER);
          console.log(renderToon(records));
          return;
        }
        console.log(NO_DAEMON_BANNER);
        for (const record of records) {
          console.log(formatHistoryText(record));
        }
      }
    },
  );
// `monitor history` scopes by workspace, not by a monitors directory, so it has
// no `--dir` flag — but `init`/`validate`/`monitor explain` all take `--dir` for
// the (different) monitors directory, so a user reasonably reaches for `--dir`
// here and hits a bare `unknown option` error (issue #420 P5). We deliberately
// do NOT alias `--dir` to `--workspace`: `--dir` means the `.claude/monitors`
// directory elsewhere, while `--workspace` is the project root, so a silent
// alias would resolve the wrong workspace (and wrong socket/db) for a user who
// passes `--dir .claude/monitors`. Instead, point them at the right flag.
appendErrorHints(monitorHistoryCommand, [
  {
    pattern: /unknown option '--dir'/,
    hint: 'monitor history scopes by --workspace (the project directory), not --dir.',
  },
]);

// Repairs for the retained work `monitor explain` lists (005 `monitor retry`).
monitorTestCommand.addCommand(monitorRetryCommand);
