/**
 * Choose the file `verify`'s file-fingerprint auto-trigger writes, and prove
 * before writing it that the monitor's `watch.globs` match it and its
 * `watch.ignore` does not (005 §16, issue #839).
 */
import path from 'node:path';
import { escape } from 'glob';
import { braceExpand, minimatch } from 'minimatch';
import { isLiteralGlob } from './verify-budget.js';

/**
 * Whether `target` is in the set `file-fingerprint` would expand `pattern` to,
 * using the matcher and platform case rules `glob` itself uses.
 */
function matches(target: string, pattern: string, baseDir: string): boolean {
  const absolute = path.isAbsolute(pattern)
    ? path.posix.normalize(pattern)
    : path.posix.join(escape(baseDir), pattern);
  return minimatch(target, absolute, {
    nocase: process.platform === 'darwin' || process.platform === 'win32',
    nocaseMagicOnly: true,
  });
}

/**
 * Whether a daemon older than issue #839 accepts `target` as a scratch key: its
 * predicate required the basename to *start* with the marker, with nothing but
 * an extension after the token.
 */
export function isLegacyScratchPath(target: string): boolean {
  return /^agentmonitors-verify-[0-9a-f]{12}(\..*)?$/.test(
    path.basename(target),
  );
}

/** One character a `[…]` class may accept; the caller's match check decides. */
function classSample(body: string): string {
  if (body.startsWith('!') || body.startsWith('^')) return 'x';
  return body.startsWith('\\') ? body.charAt(1) : body.charAt(0);
}

/**
 * A scratch basename shaped like the filename segment `segment`: its literal
 * text is kept and the first `*` becomes `agentmonitors-verify-<token>`. A
 * segment with no `*` has no room for that marker, so it yields `null`.
 */
function scratchName(segment: string, token: string): string | null {
  const marker = `agentmonitors-verify-${token}`;
  let stars = 0;
  const name = segment.replace(
    /\\(.)|\*+|\?|\[((?:\\.|[^\]])+)\]/g,
    (part: string, escaped?: string, body?: string) => {
      if (escaped !== undefined) return escaped;
      if (body !== undefined) return classSample(body);
      if (part === '?') return 'a';
      stars += 1;
      return stars === 1 ? marker : '';
    },
  );
  return stars > 0 ? name : null;
}

/**
 * A scratch path for one brace-free pattern: its static directory prefix
 * (segments before the first wildcard) plus a {@link scratchName}.
 */
function scratchCandidate(
  pattern: string,
  baseDir: string,
  token: string,
): string | null {
  const segments = pattern.split('/').filter((segment) => segment.length > 0);
  const name = scratchName(segments.pop() ?? '', token);
  if (name === null) return null;
  const dirs: string[] = [];
  for (const segment of segments) {
    if (!isLiteralGlob(segment)) break;
    dirs.push(segment);
  }
  const root = path.isAbsolute(pattern) ? path.parse(baseDir).root : baseDir;
  return path.join(root, ...dirs, name);
}

/**
 * The auto-trigger's target, or `null` when verify cannot write a file this
 * monitor would observe. Pattern globs get a new scratch file; a list of only
 * literal globs uses the watched file itself.
 */
export function resolveTriggerTarget(
  globs: readonly string[],
  ignore: readonly string[],
  baseDir: string,
  token: string,
): { kind: 'scratch' | 'literal'; path: string } | null {
  const observed = (target: string): boolean =>
    globs.some((glob) => matches(target, glob, baseDir)) &&
    !ignore.some((glob) => matches(target, glob, baseDir));

  const patterns = globs.filter((glob) => !isLiteralGlob(glob));
  if (patterns.length === 0) {
    for (const glob of globs) {
      const target = path.resolve(baseDir, glob);
      if (observed(target)) return { kind: 'literal', path: target };
    }
    return null;
  }
  for (const pattern of patterns.flatMap((glob) => braceExpand(glob))) {
    const target = scratchCandidate(pattern, baseDir, token);
    if (target !== null && observed(target))
      return { kind: 'scratch', path: target };
  }
  return null;
}
