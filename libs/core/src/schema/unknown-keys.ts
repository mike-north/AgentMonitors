/**
 * Advisories for authored keys that nothing reads, so a misspelling does not
 * silently drop the author's intent (001 §3). They never invalidate a monitor:
 * definitions with extra keys keep running.
 */
import type { JsonSchema, ObservationSource } from '../observation/types.js';
import { FRONTMATTER_KEYS } from './monitor-schema.js';
import type { MonitorDefinition } from './types.js';

/** Edit distance counting an adjacent transposition as one edit. */
function distance(a: string, b: string): number {
  let previous: number[] = [];
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      let best = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, (previous[j - 2] ?? 0) + 1);
      }
      next.push(best);
    }
    previous = row;
    row = next;
  }
  return row[b.length] ?? 0;
}

/** The candidate that `key` is evidently a misspelling of, if any. @internal */
export function closestKey(
  candidates: readonly string[],
  key: string,
): string | undefined {
  // Short keys tolerate one edit; two would relate unrelated words.
  const limit = key.length <= 4 ? 1 : 2;
  let best: string | undefined;
  let bestDistance = limit + 1;
  for (const candidate of candidates) {
    if (Math.abs(candidate.length - key.length) >= bestDistance) continue;
    const found = distance(key.toLowerCase(), candidate.toLowerCase());
    if (found < bestDistance) {
      best = candidate;
      bestDistance = found;
    }
  }
  return best;
}

function suggestion(candidate: string | undefined): string {
  return candidate === undefined ? '' : ` Did you mean "${candidate}"?`;
}

/** The advisory for one unknown top-level key. @internal */
export function topLevelKeyWarning(
  key: string,
  watchKeys: readonly string[] = [],
): string {
  let hint = suggestion(closestKey(FRONTMATTER_KEYS, key));
  if (key === 'cron') hint = ' Put it under "cadence".';
  else if (hint === '' && watchKeys.includes(key))
    hint = ' Put it under "watch".';
  return `${key}: unknown key, ignored.${hint}`;
}

interface WatchKeys {
  names: Set<string>;
  patterns: string[];
  /** The schema says what extra keys mean, so none of them is a mistake. */
  governsExtras: boolean;
}

/** Collect the keys a source schema declares, including in its branches. */
function collectKeys(schema: unknown, keys: WatchKeys): void {
  if (schema === null || typeof schema !== 'object') return;
  const node = schema as Record<string, unknown>;
  if (node['additionalProperties'] !== undefined) keys.governsExtras = true;
  for (const name of Object.keys(node['properties'] ?? {}))
    keys.names.add(name);
  keys.patterns.push(...Object.keys(node['patternProperties'] ?? {}));
  for (const branch of ['allOf', 'anyOf', 'oneOf', 'if', 'then', 'else']) {
    for (const child of [node[branch]].flat()) collectKeys(child, keys);
  }
}

function matchesPattern(pattern: string, key: string): boolean {
  try {
    return new RegExp(pattern, 'u').test(key);
  } catch {
    return false;
  }
}

/** Keys the runtime reads from `watch` for a source, beyond its schema. */
function runtimeWatchKeys(sourceName: string): string[] {
  return sourceName === 'schedule'
    ? ['interval', 'cron', 'timezone']
    : ['interval'];
}

function watchKeyWarnings(
  watch: Record<string, unknown>,
  sourceName: string,
  scopeSchema: JsonSchema,
): { warnings: string[]; names: string[] } {
  const keys: WatchKeys = {
    names: new Set(),
    patterns: [],
    governsExtras: false,
  };
  collectKeys(scopeSchema, keys);
  // A schema that declares nothing, or rules on extra keys itself, is left to
  // schema validation: there is nothing to compare against.
  if (keys.governsExtras || keys.names.size + keys.patterns.length === 0) {
    return { warnings: [], names: [...keys.names] };
  }
  const known = [...keys.names, ...runtimeWatchKeys(sourceName)];
  const warnings = Object.keys(watch)
    .filter(
      (key) =>
        key !== 'type' &&
        !known.includes(key) &&
        !keys.patterns.some((pattern) => matchesPattern(pattern, key)),
    )
    .map((key) => {
      let hint = suggestion(closestKey(known, key));
      if (key === 'cron' || key === 'timezone')
        hint = ' Put it under "cadence".';
      else if (hint === '') {
        const top = closestKey(FRONTMATTER_KEYS, key);
        if (top !== undefined)
          hint = ` Did you mean the top-level key "${top}"?`;
      }
      return `watch.${key}: unknown key for source "${sourceName}", ignored.${hint}`;
    });
  return { warnings, names: [...keys.names] };
}

/**
 * Advisories for a parsed monitor's unknown top-level and `watch` keys. Without
 * a registered source only the top-level keys can be judged.
 *
 * @param monitor - A successfully parsed monitor.
 * @param source - The registered source named by `watch.type`, when known.
 * @public
 */
export function monitorKeyWarnings(
  monitor: MonitorDefinition,
  source?: Pick<ObservationSource, 'name' | 'scopeSchema'>,
): string[] {
  const watch = source
    ? watchKeyWarnings(
        monitor.frontmatter.watch,
        source.name,
        source.scopeSchema,
      )
    : { warnings: [], names: [] };
  return [
    ...(monitor.unknownKeys ?? []).map((key) =>
      topLevelKeyWarning(key, watch.names),
    ),
    ...watch.warnings,
  ];
}
