/** Read and validate bounded monitor definitions while preserving file-local diagnostics. */
import path from 'node:path';
import matter from 'gray-matter';
import type { z } from 'zod';
import {
  closestKey,
  typeMismatchMessage,
  valueAt,
  withValue,
  yamlPath,
} from '../schema/diagnostics.js';
import { MAX_MONITOR_BYTES } from '../schema/input-limits.js';
import {
  FRONTMATTER_KEYS,
  monitorFrontmatterSchema,
} from '../schema/monitor-schema.js';
import type { MonitorDefinition } from '../schema/types.js';
import { topLevelKeyWarning } from '../schema/unknown-keys.js';
import { readMonitorFileSync } from './read-monitor-file.js';

/**
 * gray-matter picks its parser from the text after the opening `---` and ships
 * engines that evaluate JavaScript. Monitor files are read before a workspace
 * opts in, so only YAML is ever parsed, and the other engines are replaced as a
 * second barrier. Passing options also turns off gray-matter's process-wide
 * cache, which never evicts and hides a YAML error on the second read.
 */
const FRONTMATTER_LANGUAGES = new Set(['', 'yaml', 'yml']);
const refuseToParse = (): never => {
  throw new Error('Unsupported frontmatter language');
};
const YAML_ONLY = {
  engines: {
    javascript: refuseToParse,
    js: refuseToParse,
    coffee: refuseToParse,
    coffeescript: refuseToParse,
    cson: refuseToParse,
    json: refuseToParse,
    toml: refuseToParse,
  },
};

export interface ParseResult {
  ok: true;
  monitor: MonitorDefinition;
}

export interface ParseError {
  ok: false;
  filePath: string;
  error: string;
  /** Machine-readable admission failure; ordinary parse errors omit it. */
  code?: 'INPUT_LIMIT_EXCEEDED';
}

export type ParseOutcome = ParseResult | ParseError;

/** Derive the identity of an authored definition, including one that failed to parse. @internal */
export function monitorIdFromPath(filePath: string): string {
  // Folder monitor: `<id>/MONITOR.md` (id = parent dir). Flat monitor: `<id>.md`
  // (id = path.parse stem). Guard empty/dot-prefixed ids (e.g. `.md`, `.foo.md`).
  const base = path.basename(filePath);
  return base === 'MONITOR.md'
    ? path.basename(path.dirname(filePath))
    : path.parse(filePath).name;
}

const WATCH_EXAMPLE = 'watch: { type: file-fingerprint, globs: ["src/**"] }';

/** `line`/`column` in the parser's mark are zero-based within the frontmatter. */
function yamlErrorMessage(error: unknown, filePath: string): string {
  const { reason, mark, message } = error as {
    reason?: string;
    mark?: { line: number; column: number };
    message?: string;
  };
  // The frontmatter handed to the parser starts on the opening `---` line, so
  // its line numbers are already the file's once made one-based.
  const position = mark
    ? `:${String(mark.line + 1)}:${String(mark.column + 1)}`
    : '';
  return `Failed to parse YAML frontmatter at ${filePath}${position}: ${reason ?? message ?? String(error)}`;
}

/** Word one schema issue in terms of the YAML the author wrote. */
function describeIssue(
  issue: z.core.$ZodIssue,
  data: unknown,
  prefix: PropertyKey[] = [],
): string {
  const segments = [...prefix, ...issue.path];
  const path = yamlPath(segments) || 'frontmatter';
  const value = valueAt(data, segments);
  if (value === undefined) {
    if (path === 'watch') {
      return `watch: a watch block is required, e.g. ${WATCH_EXAMPLE}`;
    }
    if (issue.code === 'invalid_type')
      return `${path}: required field is missing.`;
  }
  if (issue.code === 'invalid_type') {
    if (segments.length === 0) {
      const got = Array.isArray(value) ? 'list' : typeof value;
      return `${path}: expected a mapping of "key: value" lines, got a ${got}.`;
    }
    const message = typeMismatchMessage(segments, [issue.expected], value);
    return path === 'watch' ? `${message} Example: ${WATCH_EXAMPLE}` : message;
  }
  if (issue.code === 'invalid_union' && issue.errors.length > 0) {
    // Report the alternative the author evidently meant: the one that is
    // closest to matching. A tie says nothing about intent.
    const [best, next] = [...issue.errors].sort((a, b) => a.length - b.length);
    if (best && best.length > 0 && best.length !== next?.length) {
      return best
        .map((inner) => describeIssue(inner, data, segments))
        .join('; ');
    }
    if (path === 'cadence') {
      return 'cadence: set either "interval" or "cron" (with optional "timezone").';
    }
  }
  return `${path}: ${withValue(issue.message, segments, value)}`;
}

/**
 * Parse a MONITOR.md file from its raw content.
 *
 * @param content - Raw file content (frontmatter + body)
 * @param filePath - Absolute path to the MONITOR.md file
 */
export function parseMonitor(content: string, filePath: string): ParseOutcome {
  if (Buffer.byteLength(content, 'utf8') > MAX_MONITOR_BYTES) {
    return monitorByteLimitError(filePath);
  }
  const id = monitorIdFromPath(filePath);
  if (!id || id.startsWith('.')) {
    return {
      ok: false,
      filePath,
      error: 'Could not derive a monitor id from the file path',
    };
  }

  let parsed: matter.GrayMatterFile<string>;
  try {
    const source = content.startsWith('\uFEFF') ? content.slice(1) : content;
    const language = matter.test(source)
      ? (/^---([^\n]*)/.exec(source)?.[1] ?? '').trim().toLowerCase()
      : '';
    if (!FRONTMATTER_LANGUAGES.has(language)) {
      return {
        ok: false,
        filePath,
        error: 'Frontmatter must be YAML: the opening line must be exactly ---',
      };
    }
    parsed = matter(source, YAML_ONLY);
  } catch (error) {
    return { ok: false, filePath, error: yamlErrorMessage(error, filePath) };
  }

  const result = monitorFrontmatterSchema.safeParse(parsed.data);
  const data: unknown = parsed.data;
  const unknownKeys =
    data !== null && typeof data === 'object' && !Array.isArray(data)
      ? Object.keys(data).filter((key) => !FRONTMATTER_KEYS.includes(key))
      : [];
  if (!result.success) {
    // A misspelled key often explains the failure, so name it alongside.
    const cadenceTypo = closestKey(unknownKeys, 'cadence');
    const parts = [
      ...result.error.issues.map((issue) => {
        const message = describeIssue(issue, parsed.data);
        return cadenceTypo !== undefined &&
          issue.code === 'custom' &&
          issue.params?.['scheduleTiming'] === true
          ? `${message} (found ${cadenceTypo}: did you mean "cadence"?)`
          : message;
      }),
      ...unknownKeys.map((key) => topLevelKeyWarning(key)),
    ];
    // Sentence periods would double up with the separator.
    const messages = parts
      .map((part, i) => (i < parts.length - 1 ? part.replace(/\.$/, '') : part))
      .join('; ');
    return {
      ok: false,
      filePath,
      error: messages,
      ...(result.error.issues.some(
        (issue) =>
          issue.code === 'custom' && issue.params?.['inputLimit'] === true,
      )
        ? { code: 'INPUT_LIMIT_EXCEEDED' as const }
        : {}),
    };
  }

  return {
    ok: true,
    monitor: {
      id,
      displayName: result.data.name ?? id,
      frontmatter: result.data,
      instructions: parsed.content.trim(),
      filePath,
      ...(unknownKeys.length > 0 ? { unknownKeys } : {}),
    },
  };
}

/**
 * Parse a MONITOR.md file from its path on disk.
 *
 * @param filePath - Absolute path to the MONITOR.md file
 */
export function parseMonitorFile(filePath: string): ParseOutcome {
  try {
    const content = readMonitorFileSync(filePath);
    return content === undefined
      ? monitorByteLimitError(filePath)
      : parseMonitor(content, filePath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, filePath, error: `Failed to read file: ${message}` };
  }
}

/** A shared admission diagnostic for direct file parsing and discovery. @internal */
export function monitorByteLimitError(filePath: string): ParseError {
  return {
    ok: false,
    filePath,
    code: 'INPUT_LIMIT_EXCEEDED',
    error: `INPUT_LIMIT_EXCEEDED: monitor must be at most ${String(MAX_MONITOR_BYTES)} UTF-8 bytes`,
  };
}
