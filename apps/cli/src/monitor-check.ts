/**
 * The definition checks `validate`, `scan` and `doctor` share, so none of them
 * reports success for a monitor another one rejects.
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import {
  parseMonitor,
  readMonitorFileSync,
  scanMonitors,
  SourceRegistry,
  validateWatchScope,
  type ScanResult,
} from '@agentmonitors/core';
import { hasFileFingerprintMatches } from '@agentmonitors/source-file-fingerprint';
import { registerCoreSources } from './sources.js';

const MONITOR_FILE_NAME = 'MONITOR.md';

/** Advisory for a file-fingerprint monitor that currently matches nothing. */
export const ZERO_MATCH_GLOB_WARNING =
  'watch.globs match no files, so there is nothing to detect changes in. Check watch.globs, watch.ignore and watch.cwd.';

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
}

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
 * Discover monitors under a monitors directory, or the one monitor in a single
 * monitor folder. Discovery ignores a depth-0 `MONITOR.md` (001), which on its
 * own would let a monitor folder pass as "no monitors".
 */
async function discover(monitorsPath: string): Promise<ScanResult> {
  const result = await scanMonitors(monitorsPath);
  const root = path.resolve(monitorsPath);
  const own = path.join(root, MONITOR_FILE_NAME);
  const hasFolderMonitors = [
    ...result.monitors.map((m) => m.monitor),
    ...result.errors,
  ].some((entry) => path.basename(entry.filePath) === MONITOR_FILE_NAME);
  if (!isFile(own) || hasFolderMonitors || result.monitors.length > 0) {
    return result;
  }
  if (path.basename(root) !== 'monitors') return parseSingleMonitor(own);
  if (result.errors.length > 0) return result;
  return {
    monitors: [],
    errors: [
      {
        ok: false,
        filePath: own,
        error: `A ${MONITOR_FILE_NAME} directly in the monitors directory is not a monitor. Move it to <id>/${MONITOR_FILE_NAME} inside that directory.`,
      },
    ],
    duplicateIds: [],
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
  const monitors = result.monitors.filter(({ monitor }) => {
    const sourceName = monitor.frontmatter.watch.type;
    const source = registry.get(sourceName);
    // `validateWatchScope` is the shared core helper (schema check plus
    // friendlier diagnoses), also used by `watch declare` (005 §14.4).
    const { type: _type, ...watchConfig } = monitor.frontmatter.watch;
    const errors = source
      ? validateWatchScope(watchConfig, source.scopeSchema, source.name)
      : [
          `Unknown source "${sourceName}". Available sources: ${registry.names().join(', ')}`,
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
  };
}

/** Ids of valid file-fingerprint monitors that currently match no files. */
export async function findZeroMatchGlobMonitors(
  monitors: readonly ParsedMonitor[],
  workspacePath: string,
): Promise<string[]> {
  const ids: string[] = [];
  for (const { monitor } of monitors) {
    if (monitor.frontmatter.watch.type !== 'file-fingerprint') continue;
    const { type: _type, ...watchConfig } = monitor.frontmatter.watch;
    try {
      if (!(await hasFileFingerprintMatches(watchConfig, workspacePath))) {
        ids.push(monitor.id);
      }
    } catch {
      // An unreadable match is not evidence of an empty one; the tick reports it.
    }
  }
  return ids;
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
