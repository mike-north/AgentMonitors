/** Discover monitor definitions through bounded intake, retaining per-file diagnostics. */
import type { Dirent } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { glob, globSync, type GlobOptions } from 'glob';
import type { ParseError, ParseOutcome, ParseResult } from './parse-monitor.js';
import { monitorByteLimitError, parseMonitor } from './parse-monitor.js';
import { readMonitorFile } from './read-monitor-file.js';

/**
 * A monitor id derived from a directory name or a flat filename that more than one
 * parsed monitor resolves to.
 *
 * Duplicate ids are a correctness hazard, not a cosmetic one: runtime state is keyed
 * by `monitorId`, so two monitors sharing an id would alias each other's persisted
 * source and notify state (SP2).
 */
export interface DuplicateMonitorId {
  /** The colliding monitor id (derived from a directory name or a flat filename). */
  id: string;
  /** Absolute paths of the monitor files that derive this id (at least two). */
  filePaths: string[];
}

export interface ScanResult {
  monitors: ParseResult[];
  errors: ParseError[];
  /**
   * Monitor ids that more than one successfully-parsed monitor derives. Empty when
   * all ids are unique. Callers MUST treat a non-empty list as an error (SP2); the
   * runtime refuses to tick and the CLI surfaces it.
   */
  duplicateIds: DuplicateMonitorId[];
}

/** Progress and result callbacks for a hosted discovery scan. @public */
export interface MonitorScanOptions {
  /** Called after a filesystem operation or parse completes. */
  onProgress?: () => void;
  /** Receives parsed results in sorted path order. Awaited for backpressure. */
  onOutcome?: (outcome: ParseOutcome) => Promise<void>;
}

function scanFilesystem(
  onProgress: () => void,
): NonNullable<GlobOptions['fs']> {
  const readDirectory = async (filePath: string): Promise<Dirent[]> => {
    const directory = await fs.opendir(filePath, { bufferSize: 256 });
    onProgress();
    const entries: Dirent[] = [];
    for await (const entry of directory) {
      entries.push(entry);
      onProgress();
    }
    return entries;
  };
  return {
    readdir: (filePath, _options, callback) => {
      void readDirectory(filePath).then(
        (entries) => {
          callback(null, entries);
        },
        (error: unknown) => {
          callback(error as NodeJS.ErrnoException);
        },
      );
    },
    promises: {
      readdir: readDirectory,
      lstat: (filePath) => fs.lstat(filePath).finally(onProgress),
      readlink: (filePath) => fs.readlink(filePath).finally(onProgress),
      realpath: (filePath) => fs.realpath(filePath).finally(onProgress),
    },
  };
}

/**
 * Scan a directory for MONITOR.md files, parse each, and return results + errors.
 *
 * @param baseDir - Directory to scan (e.g., `~/.claude/monitors` or `<project>/.claude/monitors`)
 * @public
 */
export function scanMonitors(baseDir: string): Promise<ScanResult> {
  return scanMonitorDefinitions(baseDir);
}

/** Scan monitor definitions and report progress while the scan runs. @public */
export function scanMonitorsWithProgress(
  baseDir: string,
  options: MonitorScanOptions,
): Promise<ScanResult> {
  return scanMonitorDefinitions(baseDir, options);
}

async function scanMonitorDefinitions(
  baseDir: string,
  options?: MonitorScanOptions,
): Promise<ScanResult> {
  // Folder monitors live at `<id>/MONITOR.md` (at least one directory deep — the
  // folder name is the id). A bare `<monitors-root>/MONITOR.md` at depth-0 is NOT
  // a valid monitor (it would derive its id from the monitors-root name), so it is
  // excluded. Flat monitors are `<id>.md` files directly in the monitors dir;
  // markdown assets nested inside a folder monitor are intentionally NOT discovered
  // (only depth-1 `*.md`, minus any stray MONITOR.md the flat glob would pick up).
  const resolvedBase = path.resolve(baseDir);
  const globOptions = { cwd: baseDir, absolute: true } as const;
  const onProgress = options?.onProgress;
  const { onOutcome } = options ?? {};
  const scan = (pattern: string) =>
    onProgress || onOutcome
      ? glob(
          pattern,
          onProgress
            ? { ...globOptions, fs: scanFilesystem(onProgress) }
            : globOptions,
        )
      : globSync(pattern, globOptions);
  const folders = scan('**/MONITOR.md');
  const folderMatches = (
    folders instanceof Promise ? await folders : folders
  ).filter((filePath) => path.dirname(path.resolve(filePath)) !== resolvedBase);
  // Dot-prefixed files and directories are ignored by the default glob options.
  const flat = scan('*.md');
  const flatMatches = (flat instanceof Promise ? await flat : flat).filter(
    (filePath) => path.basename(filePath) !== 'MONITOR.md',
  );
  // Sort for deterministic output regardless of filesystem order.
  const matches = [...folderMatches, ...flatMatches].sort();

  const parse = async (filePath: string): Promise<ParseOutcome> => {
    const absolutePath = path.resolve(filePath);
    try {
      const content = await readMonitorFile(absolutePath, onProgress);
      return content === undefined
        ? monitorByteLimitError(absolutePath)
        : parseMonitor(content, absolutePath);
    } catch {
      return {
        ok: false,
        filePath: absolutePath,
        error: 'Failed to read file',
      };
    } finally {
      onProgress?.();
    }
  };
  const monitors: ParseResult[] = [];
  const errors: ParseError[] = [];
  // Limit hosted intake so backpressure bounds the number of parsed files
  // waiting to cross IPC. Offline discovery retains its existing read order.
  const batchSize = onOutcome ? 8 : Math.max(matches.length, 1);
  for (let index = 0; index < matches.length; index += batchSize) {
    const outcomes = await Promise.all(
      matches.slice(index, index + batchSize).map(parse),
    );
    for (const outcome of outcomes) {
      if (onOutcome) await onOutcome(outcome);
      if (outcome.ok) monitors.push(outcome);
      else errors.push(outcome);
    }
  }

  // Group parsed monitors by their id; any id claimed by more than one file is a
  // collision (SP2). The sorted input order is preserved by Map insertion order.
  const filePathsById = new Map<string, string[]>();
  for (const { monitor } of monitors) {
    const existing = filePathsById.get(monitor.id);
    if (existing) {
      existing.push(monitor.filePath);
    } else {
      filePathsById.set(monitor.id, [monitor.filePath]);
    }
  }

  const duplicateIds: DuplicateMonitorId[] = [];
  for (const [id, filePaths] of filePathsById) {
    if (filePaths.length > 1) {
      duplicateIds.push({ id, filePaths });
    }
  }

  return { monitors, errors, duplicateIds };
}
