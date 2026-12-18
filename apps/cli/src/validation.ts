import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { reportError } from './output.js';

const MONITOR_FILE_NAME = 'MONITOR.md';

/**
 * Validate that a path exists and is a directory.
 * Reports an error (text or JSON) and sets exit code 1 on failure.
 *
 * @returns `true` if the path is a valid directory, `false` otherwise.
 */
export function requireDirectory(dirPath: string, json: boolean): boolean {
  if (!existsSync(dirPath)) {
    reportError(`path "${dirPath}" does not exist`, json);
    return false;
  }
  try {
    if (!statSync(dirPath).isDirectory()) {
      reportError(
        `"${dirPath}" is a file, not a directory. Pass the directory containing MONITOR.md files. To test a single monitor file, use: agentmonitors monitor test '${dirPath}'`,
        json,
      );
      return false;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    reportError(`Cannot access "${dirPath}": ${msg}`, json);
    return false;
  }
  return true;
}

/**
 * Resolve the `MONITOR.md` file a `monitor test` argument names. Accepts
 * either the file itself or the monitor's folder (the folder name is the
 * monitor ID, so the folder is the natural argument — issue #800). A folder
 * that does not directly contain a `MONITOR.md` file is rejected with a
 * redirect to `validate`, the symmetric command for a whole directory, rather
 * than a raw `EISDIR` read error (issue #338, item 6). Reports an error (text
 * or JSON) and sets exit code 1 on failure.
 *
 * @returns the path of the monitor file to read, or `undefined` on failure.
 */
export function resolveMonitorFile(
  filePath: string,
  json: boolean,
): string | undefined {
  if (!existsSync(filePath)) {
    reportError(`Monitor file not found: ${filePath}`, json);
    return undefined;
  }
  try {
    if (!statSync(filePath).isDirectory()) return filePath;
    const candidate = join(filePath, MONITOR_FILE_NAME);
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    reportError(
      `"${filePath}" is a directory with no ${MONITOR_FILE_NAME} file. Pass a monitor's folder or its ${MONITOR_FILE_NAME} file. To validate a whole directory of monitors, use: agentmonitors validate '${filePath}'`,
      json,
    );
    return undefined;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    reportError(`Cannot access "${filePath}": ${msg}`, json);
    return undefined;
  }
}
