/**
 * The definition checks `validate`, `scan` and `doctor` share, so none of them
 * reports success for a monitor another one rejects.
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import {
  monitorKeyWarnings,
  parseMonitor,
  readMonitorFileSync,
  scanMonitors,
  SourceRegistry,
  validateWatchScope,
  type ScanResult,
} from '@agentmonitors/core';
import { hasFileFingerprintMatches } from '@agentmonitors/source-file-fingerprint';
import { hasIncomingChangesMatches } from '@agentmonitors/source-incoming-changes';
import { registerCoreSources } from './sources.js';
import {
  COMMAND_POLL_SCAFFOLD_WARNING,
  isUntouchedCommandPollDefault,
} from './commands/scaffold-defaults.js';
import { commandPollArgvWarning } from './commands/command-argv-warning.js';

const MONITOR_FILE_NAME = 'MONITOR.md';

/** Advisory for a file-fingerprint monitor that currently matches nothing. */
export const ZERO_MATCH_GLOB_WARNING =
  'watch.globs match no files, so there is nothing to detect changes in. Check watch.globs, watch.ignore and watch.cwd.';

/** The `paths` entry an unedited incoming-changes scaffold can carry. */
const INCOMING_PLACEHOLDER_PATH = 'path/to/watch/**';

/** Advisory for an incoming-changes monitor with the placeholder path. */
export const PLACEHOLDER_PATHS_WARNING = `watch.paths is still the scaffold placeholder '${INCOMING_PLACEHOLDER_PATH}'. Replace it with the paths you want to watch.`;

/** Advisory for an incoming-changes monitor matching no tracked file. */
export const ZERO_MATCH_PATHS_WARNING =
  'watch.paths match no tracked file, so there is nothing to report changes in. Check watch.paths and watch.branch. This check assumed the project root for an omitted or relative watch.cwd, but the daemon resolves it from its own directory; if they differ, set watch.cwd to an absolute path.';

type ParsedMonitor = ScanResult['monitors'][number];
type ParseError = ScanResult['errors'][number];

/** The outcome of checking every monitor a path names. */
export interface MonitorCheckResult {
  /** Monitors that parse, name a known source and have a valid scope. */
  monitors: ParsedMonitor[];
  /** Files that could not be parsed. */
  parseErrors: ParseError[];
  /** Parsed monitors rejected for their source name or scope. */
  scopeErrors: { id: string; filePath: string; error: string }[];
  duplicateIds: ScanResult['duplicateIds'];
  /** Non-fatal notes: files found but not checked, and unknown monitor keys. */
  warnings: { id: string; warning: string }[];
}

type Discovery = ScanResult & Pick<MonitorCheckResult, 'warnings'>;

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function parseSingleMonitor(filePath: string): ScanResult {
  const content = readMonitorFileSync(filePath);
  const outcome =
    content === undefined
      ? {
          ok: false as const,
          filePath,
          error: 'INPUT_LIMIT_EXCEEDED: monitor file is too large',
        }
      : parseMonitor(content, filePath);
  return outcome.ok
    ? { monitors: [outcome], errors: [], duplicateIds: [] }
    : { monitors: [], errors: [outcome], duplicateIds: [] };
}

/**
 * Whether a markdown file opens a frontmatter block, and so was meant to be a
 * monitor. An unreadable or oversized file counts, so that it gets reported.
 */
function looksLikeMonitor(filePath: string): boolean {
  try {
    const content = readMonitorFileSync(filePath);
    return content === undefined || /^\uFEFF?---\r?\n/.test(content);
  } catch {
    return true;
  }
}

/** A folder monitor whose id is `monitors` sits inside a `monitors` directory. */
function isNamedAsMonitorsRoot(root: string): boolean {
  return (
    path.basename(root) === 'monitors' &&
    path.basename(path.dirname(root)) !== 'monitors'
  );
}

/**
 * Discover monitors under a monitors directory, or the one monitor in a single
 * monitor folder. Discovery ignores a depth-0 `MONITOR.md` (001), which on its
 * own would let a monitor folder pass as "no monitors".
 */
async function discover(monitorsPath: string): Promise<Discovery> {
  const result = await scanMonitors(monitorsPath);
  const root = path.resolve(monitorsPath);
  const own = path.join(root, MONITOR_FILE_NAME);
  if (!isFile(own)) return { ...result, warnings: [] };

  const asDirectory: Discovery = {
    ...result,
    warnings: [
      {
        id: MONITOR_FILE_NAME,
        warning: `${own} is ignored: a ${MONITOR_FILE_NAME} directly in the monitors directory is not a monitor. Move it to <id>/${MONITOR_FILE_NAME} inside that directory.`,
      },
    ],
  };
  const hasFolderMonitors = result.errors.some(
    (entry) => path.basename(entry.filePath) === MONITOR_FILE_NAME,
  );
  if (hasFolderMonitors || result.monitors.length > 0) return asDirectory;

  if (!isNamedAsMonitorsRoot(root)) {
    // Only flat files failed to parse here. One with frontmatter is a broken
    // monitor, which makes this a monitors directory.
    if (result.errors.some((entry) => looksLikeMonitor(entry.filePath))) {
      return asDirectory;
    }
    const single = parseSingleMonitor(own);
    const skipped = result.errors.map((e) => path.basename(e.filePath));
    return {
      ...single,
      warnings:
        skipped.length === 0
          ? []
          : [
              {
                id: path.basename(root),
                warning: `Checked as a single monitor folder, so these files were not checked: ${skipped.join(', ')}. If this is a monitors directory, move ${MONITOR_FILE_NAME} to <id>/${MONITOR_FILE_NAME}.`,
              },
            ],
    };
  }
  if (result.errors.length > 0) return asDirectory;
  return {
    monitors: [],
    errors: [
      {
        ok: false,
        filePath: own,
        error: `A ${MONITOR_FILE_NAME} directly in the monitors directory is not a monitor. Move it to <id>/${MONITOR_FILE_NAME} inside that directory. (A directory named \`monitors\` is read as a monitors directory.)`,
      },
    ],
    duplicateIds: [],
    warnings: [],
  };
}

/** Discover the monitors a path names and check each against its source. */
export async function checkMonitors(
  monitorsPath: string,
): Promise<MonitorCheckResult> {
  const result = await discover(monitorsPath);
  const registry = new SourceRegistry();
  registerCoreSources(registry);

  const scopeErrors: MonitorCheckResult['scopeErrors'] = [];
  const warnings = [...result.warnings];
  const monitors = result.monitors.filter(({ monitor }) => {
    const sourceName = monitor.frontmatter.watch.type;
    const source = registry.get(sourceName);
    // Unknown keys are advisory, and often explain a scope error below.
    for (const warning of monitorKeyWarnings(monitor, source)) {
      warnings.push({ id: monitor.id, warning });
    }
    // `validateWatchScope` is the shared core helper (schema check plus
    // friendlier diagnoses), also used by `watch declare` (005 §14.4).
    const { type: _type, ...watchConfig } = monitor.frontmatter.watch;
    const errors = source
      ? validateWatchScope(watchConfig, source.scopeSchema, source.name)
      : [
          `watch.type: Unknown source "${sourceName}". Available sources: ${registry.names().join(', ')}`,
        ];
    if (errors.length === 0) return true;
    scopeErrors.push({
      id: monitor.id,
      filePath: monitor.filePath,
      error: errors.join('; '),
    });
    return false;
  });

  return {
    monitors,
    parseErrors: result.errors,
    scopeErrors,
    duplicateIds: result.duplicateIds,
    warnings,
  };
}

/**
 * Warnings for valid monitors whose watch target cannot currently report
 * anything, keyed by monitor id. Without a `workspacePath` (user-level
 * monitors) only the checks that need no files run.
 */
export async function findWatchTargetWarnings(
  monitors: readonly ParsedMonitor[],
  workspacePath: string | undefined,
): Promise<Map<string, string>> {
  const warnings = new Map<string, string>();
  for (const { monitor } of monitors) {
    const warning = await watchTargetWarning(
      monitor.frontmatter.watch,
      workspacePath,
    );
    if (warning !== undefined) warnings.set(monitor.id, warning);
  }
  return warnings;
}

/** The {@link findWatchTargetWarnings} check for one monitor's `watch` block. */
export async function watchTargetWarning(
  watch: ParsedMonitor['monitor']['frontmatter']['watch'],
  workspacePath: string | undefined,
): Promise<string | undefined> {
  const { type, ...watchConfig } = watch;
  try {
    if (type === 'file-fingerprint') {
      return workspacePath !== undefined &&
        !(await hasFileFingerprintMatches(watchConfig, workspacePath))
        ? ZERO_MATCH_GLOB_WARNING
        : undefined;
    }
    if (type !== 'incoming-changes') return undefined;
    const paths = watchConfig['paths'];
    if (Array.isArray(paths) && paths.includes(INCOMING_PLACEHOLDER_PATH)) {
      return PLACEHOLDER_PATHS_WARNING;
    }
    return workspacePath !== undefined &&
      hasIncomingChangesMatches(watchConfig, workspacePath) === false
      ? ZERO_MATCH_PATHS_WARNING
      : undefined;
  } catch {
    // An unreadable match is not evidence of an empty one; the tick reports it.
    return undefined;
  }
}

/**
 * Every advisory `validate` and `scan` report for a checked tree. Warnings mark
 * no monitor invalid and do not change an exit code. `workspacePath` is
 * undefined for user-level monitors, which have no one project to resolve globs
 * against.
 */
export async function collectMonitorWarnings(
  result: MonitorCheckResult,
  workspacePath: string | undefined,
): Promise<MonitorCheckResult['warnings']> {
  const warnings = [...result.warnings];
  for (const { monitor } of result.monitors) {
    const { watch } = monitor.frontmatter;
    if (watch.type !== 'command-poll') continue;
    // A scaffold left at the `init` default watches the wrong thing for any
    // other intent (issue #388).
    if (isUntouchedCommandPollDefault(watch['command'])) {
      warnings.push({ id: monitor.id, warning: COMMAND_POLL_SCAFFOLD_WARNING });
    }
    const argvWarning = commandPollArgvWarning(watch['command']);
    if (argvWarning) {
      warnings.push({ id: monitor.id, warning: argvWarning });
    }
  }
  for (const [id, warning] of await findWatchTargetWarnings(
    result.monitors,
    workspacePath,
  )) {
    warnings.push({ id, warning });
  }
  return warnings;
}

/**
 * Derive the monitor ID from a file path, mirroring the logic in parseMonitor
 * exactly — including the empty/dot-prefixed guard. Returns an empty string
 * when the ID cannot be safely derived so the caller can fall back to the full
 * file path (matching parseMonitor's "Could not derive a monitor id" error path).
 */
export function monitorIdFromPath(filePath: string): string {
  const base = path.basename(filePath);
  const id =
    base === MONITOR_FILE_NAME
      ? path.basename(path.dirname(filePath))
      : path.parse(filePath).name;
  // Mirror parseMonitor's guard: reject empty or dot-prefixed ids (e.g. '.foo').
  if (!id || id.startsWith('.')) return '';
  return id;
}

// Old public docs used top-level `source:` + `scope:` before the current
// `watch: { type, ... }` authoring shape. Detect only that exact parse failure
// pattern so unrelated schema errors are not polluted with migration advice.
export function oldSourceScopeShapeHint(filePath: string): string | null {
  let content: string;
  try {
    // A parse failure does not authorize an unbounded second intake: the file
    // may have grown or been replaced since discovery inspected it.
    const bounded = readMonitorFileSync(filePath);
    if (bounded === undefined) return null;
    content = bounded;
  } catch {
    return null;
  }

  // Strip an optional UTF-8 BOM (U+FEFF) so Windows-saved files are not silently
  // skipped. Normalise CRLF -> LF so both line-ending styles are handled by a single
  // set of regexes.
  const normalised = content.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');

  const frontmatter = /^---\n(?<frontmatter>[\s\S]*?)\n---/.exec(normalised)
    ?.groups?.['frontmatter'];
  if (!frontmatter) return null;

  // Match `source: <value>` regardless of trailing whitespace or inline content.
  // The value itself may contain whitespace before a `#` comment.
  const rawSource = /^source:\s*(?<source>[^\n#]+)/m.exec(frontmatter)
    ?.groups?.['source'];
  const source = rawSource?.trim().replace(/^['"]|['"]$/g, '');
  // Match `scope:` whether the value is empty, inline (`scope: { ... }`), or a
  // nested block (next line is indented). Any non-whitespace/comment after the colon
  // counts as content -- we only care that the key is present.
  const hasScope = /^scope\s*:/m.test(frontmatter);
  // Same broadening for `watch:` -- present in any form means the author already
  // migrated, so we suppress the hint.
  const hasWatch = /^watch\s*:/m.test(frontmatter);
  if (!source || !hasScope || hasWatch) return null;

  return `did you mean to use the current watch shape? Move source/scope into watch:, for example: watch: { type: ${source}, ... }`;
}
