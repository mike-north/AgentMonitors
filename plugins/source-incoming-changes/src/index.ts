/**
 * Incoming-changes observation source for Agent Monitors.
 *
 * Reports per-file diffs when the tracked ref moves to a commit whose tree
 * differs under the configured git pathspecs.
 *
 * **Resumption token**: the last-seen commit SHA, persisted as `nextState`
 * (`{ ref: '<sha>' }`). The runtime hands it back as `context.previousState`.
 * On wake after downtime the diff spans however many pulls happened while the
 * daemon was offline — the net change is still correct.
 *
 * **v1 scope boundary**: this source fires on *any* movement of the tracked ref
 * that changes the configured `paths` — a pull, merge, your own commit, a reset
 * backwards, or (when tracking HEAD) a checkout. It does not claim that someone
 * else made the change. Filtering to "only others' changes / only on fetch-merge" is a deliberate
 * later refinement. A non-fast-forward advance (rebase/force-push) yields a
 * meaningful net `git diff <prev>..<current>` and will not crash; the diff may
 * include unexpected files in that case.
 */

import { execFileSync } from 'node:child_process';
import path from 'node:path';
import type {
  JsonSchema,
  Observation,
  ObservationContext,
  ObservationResult,
  ObservationSource,
} from '@agentmonitors/core';

// Re-exported so API Extractor can resolve the default export's type — and
// the core types its interface shape transitively references — from this
// package's own entry point, instead of flagging ae-forgotten-export
// warnings in the checked-in API report.
export type {
  ChangeKind,
  JsonSchema,
  Observation,
  ObservationContext,
  ObservationExecution,
  ObservationResult,
  SourceHealthProblem,
  ObservationSource,
  Urgency,
} from '@agentmonitors/core';

// ---------------------------------------------------------------------------
// Scope config parsing
// ---------------------------------------------------------------------------

interface ScopeConfig {
  paths: string[];
  branch: string | undefined;
  cwd: string;
}

function parseScopeConfig(config: Record<string, unknown>): ScopeConfig {
  const paths = config['paths'];
  if (
    !Array.isArray(paths) ||
    !paths.every((p): p is string => typeof p === 'string')
  ) {
    throw new Error('scope.paths must be an array of strings');
  }
  const branch =
    typeof config['branch'] === 'string' ? config['branch'] : undefined;
  const cwd = typeof config['cwd'] === 'string' ? config['cwd'] : process.cwd();
  return { paths, branch, cwd };
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------

interface IncomingChangesState {
  ref: string;
}

function isIncomingChangesState(value: unknown): value is IncomingChangesState {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as Record<string, unknown>)['ref'] === 'string'
  );
}

// ---------------------------------------------------------------------------
// Git helpers — all use execFileSync with an args array (no shell injection)
// ---------------------------------------------------------------------------

/** Bound on each authored value echoed into a diagnostic. */
const MAX_DIAGNOSTIC_VALUE = 160;

/**
 * Render an authored value as one quoted, control-free token. JSON escaping
 * covers C0 controls; the replacement covers C1, bidi and line separators.
 */
function quoteForDiagnostic(value: string): string {
  const bounded =
    value.length > MAX_DIAGNOSTIC_VALUE
      ? `${value.slice(0, MAX_DIAGNOSTIC_VALUE)}...`
      : value;
  return JSON.stringify(bounded).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
    (char) => `\\u{${(char.codePointAt(0) ?? 0).toString(16)}}`,
  );
}

/** Names the ref and repository; never forwards raw Git stderr. */
function refUnavailableMessage(
  cwd: string,
  branch: string | undefined,
): string {
  return `incoming-changes: could not resolve the configured ref ${quoteForDiagnostic(branch ?? 'HEAD')} to a commit in ${quoteForDiagnostic(path.resolve(cwd))}. Check watch.cwd (an accessible Git repository), watch.branch (default HEAD), and that git is installed. No baseline was established or advanced; continuous monitoring will retry.`;
}

/** 64 MiB — large enough for monorepo diffs and large text files. */
const MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Resolve the authored revision unchanged to one object ID, then separately
 * peel that ID to a commit. Appending syntax to an authored expression can
 * change a path or search regex instead of checking its type (e.g. HEAD:path
 * or :/message). Only a complete validated ID is safe to extend with ^{commit}.
 * The option terminator prevents authored refs from changing Git's invocation;
 * failures leave the last successful source checkpoint authoritative.
 */
function tryResolveCurrentRef(
  cwd: string,
  branch: string | undefined,
): string | undefined {
  const ref = branch ?? 'HEAD';
  try {
    // Each invocation must resolve exactly one complete object, in either Git
    // hash format. Never treat echoed arguments or multi-object output as state.
    const resolveObjectId = (revision: string): string | undefined => {
      const sha = execFileSync(
        'git',
        ['rev-parse', '--verify', '--end-of-options', revision],
        {
          cwd,
          encoding: 'utf-8',
          maxBuffer: MAX_BUFFER,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ).trim();
      return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha) ? sha : undefined;
    };
    const objectId = resolveObjectId(ref);
    return objectId === undefined
      ? undefined
      : resolveObjectId(`${objectId}^{commit}`);
  } catch {
    return undefined;
  }
}

// git diff --name-status status codes: A=added, M=modified, D=deleted,
// R=renamed, C=copied, T=type-change, X=unknown, etc.
type GitStatusLetter = string;

interface DiffEntry {
  status: GitStatusLetter;
  path: string;
}

/**
 * Return the list of changed files between two refs, filtered to `paths`.
 *
 * Fix 2 (maxBuffer): explicit 64 MiB limit on all execFileSync calls.
 * Fix 3 (non-ASCII paths / spaces): use `-z` (NUL-delimited output) and
 *   `-c core.quotePath=false` so paths with non-ASCII characters, spaces, or
 *   tabs are transmitted literally rather than C-quoted. With `-z`:
 *   - Fields within a record are NUL-separated.
 *   - Records are NUL-terminated.
 *   - A rename record is:  `R<score>\0<old-path>\0<new-path>\0`
 *   - A regular record is: `<status>\0<path>\0`
 *
 * Fix 1 (option injection): `--end-of-options` before the range prevents a
 *   pathological `fromRef`/`toRef` value from acting as a git flag (in
 *   practice these are SHA values from `rev-parse`, but belt-and-suspenders).
 *
 * Returns `undefined` if the diff command fails (e.g. a gc'd prev SHA).
 */
function tryGetDiffEntries(
  cwd: string,
  fromRef: string,
  toRef: string,
  paths: string[],
): DiffEntry[] | undefined {
  // Fix 3: `-c core.quotePath=false` is a top-level git option and must come
  //   BEFORE the subcommand (`diff`).  Passing it after `diff` would make git
  //   try to parse it as a revision range and fail with "bad revision".
  // Fix 3: `-z` makes output NUL-delimited so paths with spaces, tabs, or
  //   non-ASCII characters are transmitted literally (no C-quoting).
  // Fix 1: `--end-of-options` before the range prevents a pathological SHA
  //   value from being treated as a flag (belt-and-suspenders; SHAs come from
  //   rev-parse so are safe, but defence-in-depth is cheap here).
  const args = [
    '-c',
    'core.quotePath=false',
    'diff',
    '-z',
    '--name-status',
    '--end-of-options',
    `${fromRef}..${toRef}`,
    '--',
    ...paths,
  ];
  let output: Buffer;
  try {
    // Fix 2: maxBuffer; encoding: 'buffer' so NUL bytes are preserved for
    //   the NUL-delimited parser below.
    output = execFileSync('git', args, {
      cwd,
      encoding: 'buffer',
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    // A missing previous object cannot provide a delta. Rebaseline quietly at
    // the verified current commit; this is distinct from an unavailable ref.
    return undefined;
  }

  // Parse NUL-delimited output.  Each record ends with a NUL; within a
  // rename/copy record the old path and new path are also NUL-separated.
  const text = output.toString('utf-8');
  const entries: DiffEntry[] = [];

  // Split on NUL and walk the token stream.
  const tokens = text.split('\0');
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i] ?? '';
    if (token === '') {
      i++;
      continue;
    }
    // Rename / copy: status starts with R or C and is followed by two paths
    if (token.startsWith('R') || token.startsWith('C')) {
      // tokens[i+1] = old path, tokens[i+2] = new path
      const newPath = tokens[i + 2] ?? '';
      if (newPath !== '') {
        // Preserve the real first letter ('R' or 'C') so payload.status is
        // accurate — the old code hard-coded 'R' for both, misreporting copies.
        entries.push({ status: token[0] ?? token, path: newPath });
      }
      i += 3;
    } else {
      // Regular entry: status token, then path token
      const filePath = tokens[i + 1] ?? '';
      if (filePath !== '') {
        entries.push({ status: token, path: filePath });
      }
      i += 2;
    }
  }

  return entries;
}

/**
 * Fetch the current file content at the given ref via `git show`.
 * Returns `undefined` for binary files (contains a NUL byte) or on error.
 *
 * Fix 2 (maxBuffer): explicit 64 MiB limit prevents ENOBUFS on large files.
 */
function getFileContent(
  cwd: string,
  ref: string,
  filePath: string,
): string | undefined {
  try {
    const content = execFileSync('git', ['show', `${ref}:${filePath}`], {
      cwd,
      encoding: 'buffer',
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    // Omit snapshot text for binary files
    if (content.includes(0)) return undefined;
    return content.toString('utf-8');
  } catch {
    return undefined;
  }
}

/** Most commits listed for one file; older ones are only counted. */
const MAX_COMMITS = 3;
const MAX_COMMIT_FIELD = 72;

interface CommitSummary {
  sha: string;
  author: string;
  subject: string;
}

/** Commit metadata is repository-authored text: keep it one short plain line. */
function cleanCommitField(value: string): string {
  const line = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const chars = Array.from(line);
  return chars.length > MAX_COMMIT_FIELD
    ? `${chars.slice(0, MAX_COMMIT_FIELD).join('')}...`
    : line;
}

interface FileHistory {
  commits: CommitSummary[];
  total: number;
}

/**
 * Commits reachable from `toRef` but not `fromRef`, grouped by the file they
 * touch (repo-root paths, as `git diff` reports them), newest first. One git
 * call covers every changed file. Empty after a reset backwards, and on any git
 * error: the commit list is context, so it never blocks the observations.
 * `--diff-merges=c` names a merge only for files it changed against all parents.
 */
function getFileHistories(
  cwd: string,
  fromRef: string,
  toRef: string,
  paths: string[],
): Map<string, FileHistory> {
  const histories = new Map<string, FileHistory>();
  let output: string;
  try {
    output = execFileSync(
      'git',
      [
        'log',
        '-z',
        '--no-show-signature',
        '--no-renames',
        '--diff-merges=c',
        '--name-only',
        '--format=%x00%x01%h%x00%an%x00%s',
        '--end-of-options',
        `${fromRef}..${toRef}`,
        '--',
        ...paths,
      ],
      {
        cwd,
        encoding: 'utf-8',
        maxBuffer: MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  } catch {
    return histories;
  }

  // Tokens: '', `\x01<sha>`, author, subject, then that commit's file names.
  // A file name may also start with `\x01` but is never empty, so only the
  // empty token the format emits first marks a real header.
  const tokens = output.split('\0');
  let commit: CommitSummary | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] ?? '';
    if (token.startsWith('\x01') && (i === 0 || tokens[i - 1] === '')) {
      commit = {
        sha: token.slice(1),
        author: cleanCommitField(tokens[i + 1] ?? ''),
        subject: cleanCommitField(tokens[i + 2] ?? ''),
      };
      i += 2;
      continue;
    }
    // A newline separates the header from the first file name.
    const file = token.replace(/^\n/, '');
    if (file === '' || commit === undefined) continue;
    const history = histories.get(file) ?? { commits: [], total: 0 };
    history.total++;
    if (history.commits.length < MAX_COMMITS) history.commits.push(commit);
    histories.set(file, history);
  }
  return histories;
}

function describeRange(
  fromRef: string,
  toRef: string,
  { commits, total }: FileHistory,
): string {
  const range = `${fromRef.slice(0, 7)}..${toRef.slice(0, 7)}`;
  if (total === 0) return `${range}: no new commits for this file`;
  const listed = commits
    .map((c) => `${c.sha} ${c.subject} (${c.author})`)
    .join('; ');
  const more = total - commits.length;
  return `${range}: ${listed}${more > 0 ? `; and ${String(more)} more` : ''}`;
}

// ---------------------------------------------------------------------------
// changeKind mapping
// ---------------------------------------------------------------------------

/**
 * Map a git diff `--name-status` status letter to a `ChangeKind`.
 *
 * Exported for direct unit-testing of the C-vs-R distinction (copy detection
 * requires specific git conditions that are hard to reproduce deterministically
 * in a temp repo, so unit coverage of the mapper is the primary safety net).
 */
export function mapStatusToChangeKind(
  status: string,
): 'created' | 'modified' | 'deleted' {
  if (status === 'A') return 'created';
  if (status === 'D') return 'deleted';
  // C (copy) → a new path appeared; report as created.
  if (status === 'C') return 'created';
  // R (rename), M (modify), T (type change), X (unknown) — treat as modified.
  return 'modified';
}

// ---------------------------------------------------------------------------
// Observation builder
// ---------------------------------------------------------------------------

function buildObservation(
  entry: DiffEntry,
  fromRef: string,
  toRef: string,
  cwd: string,
  history: FileHistory,
): Observation {
  const changeKind = mapStatusToChangeKind(entry.status);
  const title = `Git ref change: ${entry.path} (${changeKind})`;
  // Catch-up delivery keeps the newest event's summary while its diff spans
  // every unseen step, so the range is labeled as the latest step only.
  const summary = `${title} in latest step ${describeRange(fromRef, toRef, history)}`;

  const observation: Observation = {
    title,
    summary,
    changeKind,
    objectKey: entry.path,
    queryScope: { path: entry.path },
    payload: {
      path: entry.path,
      status: entry.status,
      fromRef,
      toRef,
      commits: history.commits,
    },
  };

  if (changeKind === 'created' || changeKind === 'modified') {
    const content = getFileContent(cwd, toRef, entry.path);
    if (content !== undefined) {
      observation.snapshotText = content;
    }
  }

  return observation;
}

// ---------------------------------------------------------------------------
// Authoring check
// ---------------------------------------------------------------------------

/**
 * Whether `watch.paths` match at least one tracked file: one in the index, or
 * in the commit that `watch.branch` (default `HEAD`) resolves to. Lets
 * authoring checks flag pathspecs that can never report anything.
 *
 * Returns `undefined` when the question cannot be answered (invalid scope, not
 * a repository, unresolvable ref, Git unavailable); `observe()` reports those
 * failures itself.
 *
 * @param config - The monitor's `watch` scope, as for `observe()`.
 * @param workspacePath - The base for a relative or omitted `cwd`.
 * @public
 */
export function hasIncomingChangesMatches(
  config: Record<string, unknown>,
  workspacePath: string = process.cwd(),
): boolean | undefined {
  let scope: ReturnType<typeof parseScopeConfig>;
  try {
    scope = parseScopeConfig(config);
  } catch {
    return undefined;
  }
  const { paths, branch } = scope;
  const cwd = path.resolve(
    workspacePath,
    typeof config['cwd'] === 'string' ? config['cwd'] : '.',
  );
  const commit = tryResolveCurrentRef(cwd, branch);
  if (commit === undefined) return undefined;
  const git = (args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf-8',
      input: '',
      maxBuffer: MAX_BUFFER,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  try {
    if (git(['ls-files', '-z', '--', ...paths]) !== '') return true;
    // The tracked branch may hold files the current checkout does not.
    const emptyTree = git(['hash-object', '-t', 'tree', '--stdin']).trim();
    return (
      git(['diff', '--name-only', '-z', emptyTree, commit, '--', ...paths]) !==
      ''
    );
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// scopeSchema (JSON Schema draft-07)
// ---------------------------------------------------------------------------

const scopeSchema: JsonSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: {
    paths: {
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      description: 'Git pathspecs to filter the diff',
    },
    branch: {
      type: 'string',
      description: 'Branch ref to track (default: current HEAD)',
    },
    cwd: {
      type: 'string',
      description: 'Repository working directory for git resolution',
    },
  },
  required: ['paths'],
};

// ---------------------------------------------------------------------------
// ObservationSource implementation
// ---------------------------------------------------------------------------

const source: ObservationSource = {
  name: 'incoming-changes',
  defaultPollMs: 30_000,
  stateful: true,
  scopeSchema,

  observe(
    config: Record<string, unknown>,
    context: ObservationContext = { now: new Date() },
  ): Promise<ObservationResult> {
    // Wrap the entire body so synchronous throws (e.g. config validation) are
    // converted to rejected promises, matching the ObservationSource contract.
    try {
      const { paths, branch, cwd } = parseScopeConfig(config);

      // Unavailable input is an observation failure, never a successful empty
      // baseline. The runtime isolates the rejection and retries with its last
      // good source and notify state; diagnostics are never emitted as source events.
      const currentRef = tryResolveCurrentRef(cwd, branch);
      if (currentRef === undefined) {
        throw new Error(refUnavailableMessage(cwd, branch));
      }

      // Baseline run: no valid prior state — record the current SHA and return
      // no observations. We do NOT report the whole tree as changed.
      if (!isIncomingChangesState(context.previousState)) {
        return Promise.resolve({
          observations: [],
          nextState: { ref: currentRef },
        });
      }

      const previousRef = context.previousState.ref;

      // No advance — nothing to report
      if (currentRef === previousRef) {
        return Promise.resolve({
          observations: [],
          nextState: { ref: currentRef },
        });
      }

      // Fix 4: if the diff fails (gc'd prev SHA, force-pushed history),
      // re-baseline: record the current ref and emit nothing.
      // Issue #56: set outcome:'rebaselined' so the runtime records this as a
      // graceful re-baseline rather than a genuine no-change tick.
      const entries = tryGetDiffEntries(cwd, previousRef, currentRef, paths);
      if (entries === undefined) {
        return Promise.resolve({
          observations: [],
          nextState: { ref: currentRef },
          outcome: 'rebaselined',
        });
      }

      const histories =
        entries.length === 0
          ? new Map<string, FileHistory>()
          : getFileHistories(cwd, previousRef, currentRef, paths);
      const observations: Observation[] = entries.map((entry) =>
        buildObservation(
          entry,
          previousRef,
          currentRef,
          cwd,
          histories.get(entry.path) ?? { commits: [], total: 0 },
        ),
      );

      return Promise.resolve({
        observations,
        nextState: { ref: currentRef },
      });
    } catch (err) {
      return Promise.reject(
        err instanceof Error ? err : new Error(String(err)),
      );
    }
  },
};

export default source;
