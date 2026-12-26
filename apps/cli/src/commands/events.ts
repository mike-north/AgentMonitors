import path from 'node:path';
import { Command, Option } from 'commander';
import {
  POST_MONITOR_ID,
  scanMonitors,
  shellSingleQuote,
} from '@agentmonitors/core';
import type { EventQuery, MonitorEventRecord } from '@agentmonitors/core';
import { renderToon, resolveFormat } from '../toon-format.js';
import {
  acknowledgeEventsClient,
  listEventsClient,
  listObservationHistoryClient,
  requireDaemonServesWorkspace,
} from '../runtime-client.js';
import {
  DIFF_ELISION_MARKER,
  MAX_EVENT_DIFF,
  truncateWithMarker,
} from '../delivery-event-render.js';
import { parseIntegerOption } from '../integer-option.js';
import { reportError } from '../output.js';
import {
  reportManualDaemonError,
  resolveManualDaemonSocketPath,
} from '../manual-daemon.js';
import { appendErrorHints } from '../command-hints.js';
import { withInProcessStoreFallback } from '../manual-store-fallback.js';
import { findWorkspaceRoot } from '../workspace-resolution.js';

/**
 * The workspace whose daemon -- or, with none running, whose persisted store
 * (issue #802) -- holds the session. Defaults the same way the socket lookup
 * does, so both paths reach the same workspace.
 */
const WORKSPACE_OPTION_DESCRIPTION =
  'Workspace whose daemon or persisted store holds the session (defaults to $CLAUDE_PROJECT_DIR, else the enclosing project of the current directory)';

function resolveCommandWorkspace(workspace?: string): string {
  return path.resolve(
    workspace ?? process.env['CLAUDE_PROJECT_DIR'] ?? findWorkspaceRoot(),
  );
}

/**
 * `events ack` requires `--session` (and `events list` takes it to read one
 * session), an id the user has no obvious way to discover (issue #420 P2).
 * Point them at `session list` in `--help`, and on the missing-option error.
 */
const SESSION_DISCOVERY_HINT =
  'Run `agentmonitors session list` to find a session id.';
const REQUIRED_SESSION_ERROR_HINT = {
  pattern: /required option '--session/,
  hint: SESSION_DISCOVERY_HINT,
} as const;

function parseScope(scope?: string): Record<string, string> | undefined {
  if (!scope) return undefined;
  const entries = scope
    .split(',')
    .map((segment) => segment.trim())
    .filter(Boolean)
    .map((segment) => {
      // The value may itself contain `=`, as a URL or command line can.
      const [key, ...value] = segment.split('=');
      return [key?.trim(), value.join('=').trim()] as const;
    })
    .filter(([key, value]) => key && value) as [string, string][];
  return Object.fromEntries(entries);
}

function collectTag(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * `events list --format text` documents one record per line: a real daemon
 * event's `title`/`summary`/`monitorId` are untrusted, source- or
 * author-controlled text (a monitor's authored `name` (frontmatter), or a
 * source's own `title`/`summary` -- 002 section 5.4 / 003 section 2) that can
 * carry a raw CR, LF, Unicode line/paragraph separator, or a terminal escape
 * sequence. Left unescaped, a newline forges a second row and an ESC sequence
 * reaches the terminal unchanged (issue #449 review). Line-breaking characters
 * collapse to a single space (readable, keeps the row a single physical
 * line); every other C0/C1 control character (DEL included) is escaped to a
 * visible `\uXXXX` form instead of being dropped, so a hostile payload is
 * visible rather than silently absorbed. TAB (U+0009) is a C0 control too --
 * left raw it can still shift the visual column layout of the row -- so it is
 * escaped here rather than treated as a line-break character (issue #449
 * review). The regexes below are built entirely from `\uXXXX` escapes -- no
 * literal control byte lives in this source file.
 */
const LINE_BREAK_CHARS = new RegExp('[\\r\\n\\u2028\\u2029]+', 'g');
const OTHER_CONTROL_CHARS = new RegExp(
  // eslint-disable-next-line no-control-regex -- deliberately matching C0/C1 controls to escape them (see doc comment above)
  '[\\u0000-\\u0009\\u000B-\\u001F\\u007F-\\u009F]',
  'g',
);
export function singleLineSafe(value: string): string {
  return value
    .replace(LINE_BREAK_CHARS, ' ')
    .replace(
      OTHER_CONTROL_CHARS,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

/**
 * ISO-8601 date or date-time. A date alone is UTC midnight and a date-time with
 * no zone is local time (the `Date` rules).
 */
const ISO_8601 =
  /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function parseSince(raw: string): Date {
  const match = ISO_8601.exec(raw);
  const value = new Date(raw);
  // `Date` rolls an impossible day such as 02-30 into the next month.
  const [, year, month, day] = match ?? [];
  const calendar = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day)),
  );
  if (
    !match ||
    Number.isNaN(value.getTime()) ||
    calendar.getUTCDate() !== Number(day)
  ) {
    throw new Error(
      `--since must be an ISO-8601 date or date-time (got ${JSON.stringify(raw)}).`,
    );
  }
  return value;
}

function parseLimit(raw: string): number {
  const parsed = parseIntegerOption('--limit', raw, {
    min: 1,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.value;
}

/**
 * Reserved ids whose events belong to one session, so the workspace listing
 * never holds them (007 §4).
 */
function isSessionOnlyMonitorId(monitorId: string): boolean {
  return monitorId === POST_MONITOR_ID || monitorId.startsWith('ephemeral:');
}

/**
 * Ids defined in the workspace's default monitors directory, including
 * definitions that currently fail to parse.
 */
async function definedMonitorIds(monitorsDir: string): Promise<Set<string>> {
  const { monitors, errors } = await scanMonitors(monitorsDir);
  return new Set([
    ...monitors.map((entry) => entry.monitor.id),
    ...errors.map(({ filePath }) =>
      path.basename(filePath) === 'MONITOR.md'
        ? path.basename(path.dirname(filePath))
        : path.basename(filePath, '.md'),
    ),
  ]);
}

/**
 * The change summary under a workspace-listing row, bounded like the delivery
 * transports' one. Every line is indented and control-escaped, so untrusted
 * diff text cannot start a line that reads as another event row.
 */
function indentedDiff(diffText: string): string {
  return truncateWithMarker(diffText, MAX_EVENT_DIFF, DIFF_ELISION_MARKER)
    .replace(/\r?\n$/, '')
    .split(/\r\n|[\r\n\u2028\u2029]/)
    .map((line) => `    ${singleLineSafe(line.replaceAll('\t', '  '))}`)
    .join('\n');
}

/**
 * One `--format text` record. A session row carries that session's delivery
 * state; a workspace row has none, and carries the created time and the change
 * summary instead.
 */
function textRow(event: MonitorEventRecord, inWorkspace: boolean): string {
  // `title` is the monitor's authored name (002 §5.4, issue #449): it says what
  // the monitor is FOR, not which object moved. A multi-object source emits one
  // row per object under that shared title, so append the per-object `summary`
  // whenever it says something the title doesn't. Unlike `buildEventBlock`'s
  // detail line, `summary === body` does not suppress it: these rows never
  // render `body`, so it would drop the only per-object detail.
  const detail =
    event.summary && event.summary !== event.title
      ? `  ${singleLineSafe(event.summary)}`
      : '';
  const diagnostic = event.tagsError
    ? `  ${singleLineSafe(event.tagsError)}`
    : '';
  // `monitorId`, `title` and `summary` are untrusted, hence `singleLineSafe`;
  // the comparison above uses the raw values.
  const head = `${event.id}  ${singleLineSafe(event.monitorId)}  ${event.urgency}`;
  const tail = `${singleLineSafe(event.title)}${detail}${diagnostic}`;
  if (!inWorkspace) {
    return `${head}  ${event.messageState ?? event.deliveryState ?? 'unread'}  ${tail}`;
  }
  const row = `${head}  ${new Date(event.createdAt).toISOString()}  ${tail}`;
  return event.diffText?.trim()
    ? `${row}\n${indentedDiff(event.diffText)}`
    : row;
}

export const eventsCommand = new Command('events').description(
  'Query or acknowledge runtime events',
);

eventsCommand
  .command('list')
  // `events --help` renders only this line per subcommand, so it names both
  // modes.
  .description(
    "List the workspace's events, or one session's with --session <id>",
  )
  .option(
    '--session <id>',
    "AgentMon session id; lists that session's events with their delivery state",
  )
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option(
    '--workspace <path>',
    'Workspace to list, or whose daemon or persisted store holds the session (defaults to $CLAUDE_PROJECT_DIR, else the enclosing project of the current directory)',
  )
  .option('--monitor <id>', 'Filter by monitor id')
  .addOption(
    new Option('--urgency <urgency>', 'Filter by urgency').choices([
      'low',
      'normal',
      'high',
    ]),
  )
  .option('--tag <tag>', 'Filter by tag (repeatable)', collectTag, [])
  .option('--scope <pairs>', 'Scope filters like key=value,key2=value2')
  .option(
    '--since <iso>',
    'Only events created after this ISO-8601 date or date-time',
  )
  .option('--limit <n>', 'Only the newest n matching events')
  .option('--unread', 'Only unread events (requires --session)')
  .option(
    '--since-baseline',
    'Only include events since the session baseline (requires --session)',
  )
  .addOption(
    new Option(
      '--format <format>',
      'Output format; text is compact, one line per event (without --session, followed by indented change lines); id prints only event ids',
    )
      .choices(['toon', 'json', 'text', 'id'])

      .default(undefined, 'auto (toon for agents, text for humans)'),
  )
  .action(
    async (options: {
      session?: string;
      socket?: string;
      workspace?: string;
      monitor?: string;
      urgency?: 'low' | 'normal' | 'high';
      tag: string[];
      scope?: string;
      since?: string;
      limit?: string;
      unread?: boolean;
      sinceBaseline?: boolean;
      format: string | undefined;
    }) => {
      const format =
        options.format === 'id' ? 'id' : resolveFormat(options.format);
      try {
        // An empty `--session` is an unknown session, not the workspace mode.
        const inWorkspace = options.session === undefined;
        if (inWorkspace && (options.unread || options.sinceBaseline)) {
          reportError(
            `${options.unread ? '--unread' : '--since-baseline'} is per session and needs --session <id>. ${SESSION_DISCOVERY_HINT}`,
            format === 'json',
          );
          return;
        }
        if (
          inWorkspace &&
          options.monitor !== undefined &&
          isSessionOnlyMonitorId(options.monitor)
        ) {
          reportError(
            `Events of ${options.monitor} belong to one session and are not in the workspace listing. Pass --session <id>. ${SESSION_DISCOVERY_HINT}`,
            format === 'json',
          );
          return;
        }
        const scope = parseScope(options.scope);
        const since =
          options.since === undefined ? undefined : parseSince(options.since);
        const limit =
          options.limit === undefined ? undefined : parseLimit(options.limit);
        const workspace = resolveCommandWorkspace(options.workspace);
        const query: EventQuery = {
          ...(options.session === undefined
            ? { workspacePath: workspace }
            : { sessionId: options.session }),
          ...(options.monitor ? { monitorId: options.monitor } : {}),
          ...(options.urgency ? { urgency: options.urgency } : {}),
          ...(options.tag.length > 0 ? { tags: options.tag } : {}),
          ...(scope ? { scope } : {}),
          ...(since ? { since } : {}),
          ...(options.unread ? { unreadOnly: true } : {}),
          ...(options.sinceBaseline ? { sinceBaseline: true } : {}),
        };
        // An empty workspace listing for one monitor may mean a mistyped id:
        // ask whether the store has ever recorded anything under it.
        const checkedMonitor = inWorkspace ? options.monitor : undefined;
        const recordQuery =
          checkedMonitor === undefined
            ? undefined
            : { monitorId: checkedMonitor, workspacePath: workspace };
        // With no daemon running, read the workspace's persisted store
        // directly (issue #802).
        const {
          result: { events, recorded },
        } = await withInProcessStoreFallback(
          {
            workspacePath: workspace,
            explicitWorkspace: options.workspace !== undefined,
            explicitSocket: options.socket,
          },
          async () => {
            const socket = resolveManualDaemonSocketPath(
              options.socket,
              workspace,
            );
            if (inWorkspace) {
              await requireDaemonServesWorkspace(workspace, socket);
            }
            const listed = await listEventsClient(query, socket);
            return {
              events: listed,
              recorded:
                listed.length > 0 ||
                (recordQuery !== undefined &&
                  ((await listEventsClient(recordQuery, socket)).length > 0 ||
                    (
                      await listObservationHistoryClient(
                        { ...recordQuery, limit: 1 },
                        socket,
                      )
                    ).length > 0)),
            };
          },
          (runtime) => {
            const listed = runtime.listEvents(query);
            return {
              events: listed,
              recorded:
                listed.length > 0 ||
                (recordQuery !== undefined &&
                  (runtime.listEvents(recordQuery).length > 0 ||
                    runtime.listObservationHistory({
                      ...recordQuery,
                      limit: 1,
                    }).length > 0)),
            };
          },
          inWorkspace ? () => ({ events: [], recorded: false }) : undefined,
        );
        if (checkedMonitor !== undefined && !recorded) {
          const monitorsDir = path.join(workspace, '.claude', 'monitors');
          if (!(await definedMonitorIds(monitorsDir)).has(checkedMonitor)) {
            throw new Error(
              `Unknown monitor: ${checkedMonitor}. ${monitorsDir} defines no monitor with this id, and workspace ${workspace} has no events or observations recorded for it.`,
            );
          }
        }
        // Newest first, so the limit keeps the latest events.
        const shown = events.slice(0, limit);
        if (format === 'id') {
          for (const event of shown) console.log(event.id);
          return;
        }
        if (format === 'json') {
          console.log(JSON.stringify(shown, null, 2));
          return;
        }
        if (format === 'toon') {
          console.log(renderToon(shown));
          return;
        }
        // text format
        if (shown.length === 0) {
          console.log('No events found.');
          return;
        }
        for (const event of shown) {
          console.log(textRow(event, inWorkspace));
        }
      } catch (error) {
        reportManualDaemonError(error, format === 'json');
      }
    },
  )
  .addHelpText(
    'after',
    `
Without --session, lists every event the workspace's monitors have produced,
read-only. It shows and changes no delivery state (unread, claimed or
acknowledged), because that is per session.

With --session <id>, lists the events projected into that session, with its
delivery state. ${SESSION_DISCOVERY_HINT}`,
  );

const eventsAckCommand = eventsCommand
  .command('ack')
  // Same requirement, same reason as `events list` above (issue #389 P3).
  .description(
    'Acknowledge one or more events for a session (requires --session <id>)',
  )
  .requiredOption('--session <id>', 'AgentMon session id (required)')
  .option('--socket <path>', 'Unix domain socket path for the daemon')
  .option('--workspace <path>', WORKSPACE_OPTION_DESCRIPTION)
  .option(
    '--event-ids <ids>',
    'Comma-separated event ids, all of which must belong to the session; omit to ack all unread (except any rows leased by an in-flight delivery reservation)',
  )
  .action(
    async (options: {
      session: string;
      socket?: string;
      workspace?: string;
      eventIds?: string;
    }) => {
      const ids = options.eventIds
        ?.split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      try {
        // `--event-ids ","` must not pass for a successful ack of nothing.
        if (ids?.length === 0) {
          throw new Error('--event-ids named no event ids');
        }
        const workspace = resolveCommandWorkspace(options.workspace);
        // With no daemon that accepted the connection, apply the same core
        // acknowledgement to the persisted store (issue #802). A daemon that
        // received the request but never replied is reported as an unknown
        // outcome below and never re-applied here.
        const { result: acknowledged } = await withInProcessStoreFallback(
          {
            workspacePath: workspace,
            explicitWorkspace: options.workspace !== undefined,
            explicitSocket: options.socket,
          },
          async () =>
            await acknowledgeEventsClient(
              options.session,
              ids,
              resolveManualDaemonSocketPath(options.socket, workspace),
            ),
          (runtime) => {
            // A bare ack skips rows leased by a live daemon's in-flight
            // delivery reservations (issue #300). Those exist only in that
            // daemon's memory, and the store cannot prove no daemon shares
            // it, so the store path acknowledges only the ids it is given.
            if (ids === undefined) {
              throw new Error(
                'Nothing acknowledged: with no daemon reachable, `events ack` needs --event-ids naming the events you handled (from `events list --unread`).',
              );
            }
            return runtime.acknowledgeSession(options.session, ids);
          },
        );
        // A daemon older than this CLI reports no count.
        console.log(
          acknowledged === undefined
            ? 'Acknowledged events.'
            : `Acknowledged ${String(acknowledged)} ${acknowledged === 1 ? 'event' : 'events'}.`,
        );
      } catch (error) {
        reportManualDaemonError(error, false, {
          action: 'Events ack',
          checkCommand: `agentmonitors events list --session ${shellSingleQuote(options.session)} --unread`,
        });
      }
    },
  )
  .addHelpText('after', `\n${SESSION_DISCOVERY_HINT}`);
appendErrorHints(eventsAckCommand, [REQUIRED_SESSION_ERROR_HINT]);
