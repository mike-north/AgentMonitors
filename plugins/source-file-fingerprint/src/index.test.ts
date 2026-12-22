import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  claudeCodeAdapter,
  createDb,
  validateScope,
  type Observation,
} from '@agentmonitors/core';
import source, {
  hasFileFingerprintMatches,
  isNotFoundError,
  observeFileFingerprint,
} from './index.js';

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'fp-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

describe('source-file-fingerprint', () => {
  it('reports progress after each glob, ignore expansion, sample and departure check', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, 'a.md'), 'a');
    writeFileSync(path.join(dir, 'b.md'), 'b');
    writeFileSync(path.join(dir, 'skip.md'), 'skip');
    const onProgress = vi.fn();
    const config = { globs: ['*.md', 'missing/*.md'], ignore: 'skip.md' };
    const first = await observeFileFingerprint(
      config,
      { now: new Date(), workspacePath: dir },
      onProgress,
    );
    // One ignore expansion, two glob expansions, two samples.
    expect(onProgress).toHaveBeenCalledTimes(5);
    expect(first).toEqual(
      await source.observe(config, { now: new Date(), workspacePath: dir }),
    );
    rmSync(path.join(dir, 'b.md'));
    onProgress.mockClear();
    await observeFileFingerprint(
      config,
      { now: new Date(), workspacePath: dir, previousState: first.nextState },
      onProgress,
    );
    // One ignore expansion, two glob expansions, one sample, one departure.
    expect(onProgress).toHaveBeenCalledTimes(5);
  });

  it('has correct name and scopeSchema', () => {
    expect(source.name).toBe('file-fingerprint');
    expect(source.scopeSchema).toHaveProperty('properties');
  });

  it('detects file changes on subsequent runs', async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'a.txt');
    writeFileSync(filePath, 'hello');

    const baseline = await source.observe(
      { globs: ['*.txt'], cwd: dir },
      { now: new Date() },
    );

    writeFileSync(filePath, 'world');
    const result = await source.observe(
      { globs: ['*.txt'], cwd: dir },
      { previousState: baseline.nextState, now: new Date() },
    );

    expect(result.observations).toHaveLength(1);
    expect(result.observations[0]?.title).toContain('a.txt');
    const snap = result.observations[0]?.snapshot as {
      previousHash: string;
      currentHash: string;
    };
    expect(snap.previousHash).not.toBe(snap.currentHash);
  });

  it('returns no observations when files have not changed', async () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, 'stable.txt'), 'same content');

    const baseline = await source.observe(
      { globs: ['*.txt'], cwd: dir },
      { now: new Date() },
    );
    const result = await source.observe(
      { globs: ['*.txt'], cwd: dir },
      { previousState: baseline.nextState, now: new Date() },
    );

    expect(result.observations).toHaveLength(0);
  });

  describe('workspace-relative path resolution (issue #193)', () => {
    it('resolves relative globs from context.workspacePath instead of process cwd', async () => {
      const workspacePath = makeTempDir();
      const otherCwd = makeTempDir();
      mkdirSync(path.join(workspacePath, 'watched'), { recursive: true });
      const filePath = path.join(workspacePath, 'watched', 'note.md');
      writeFileSync(filePath, 'hello');

      const originalCwd = process.cwd();
      process.chdir(otherCwd);
      try {
        const result = await source.observe(
          { globs: ['watched/**/*.md'] },
          { now: new Date(), workspacePath },
        );

        const next = result.nextState as {
          fingerprints: Record<string, string>;
        };
        expect(Object.keys(next.fingerprints)).toEqual([filePath]);
        expect(result.outcome).toBeUndefined();
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('resolves relative cwd from context.workspacePath', async () => {
      const workspacePath = makeTempDir();
      mkdirSync(path.join(workspacePath, 'docs'), { recursive: true });
      const filePath = path.join(workspacePath, 'docs', 'readme.md');
      writeFileSync(filePath, 'hello');

      const result = await source.observe(
        { globs: ['*.md'], cwd: 'docs' },
        { now: new Date(), workspacePath },
      );

      const next = result.nextState as { fingerprints: Record<string, string> };
      expect(Object.keys(next.fingerprints)).toEqual([filePath]);
    });

    it('honors absolute cwd and absolute globs unchanged', async () => {
      const workspacePath = makeTempDir();
      const absoluteRoot = makeTempDir();
      mkdirSync(path.join(workspacePath, 'docs'), { recursive: true });
      mkdirSync(path.join(absoluteRoot, 'docs'), { recursive: true });
      const cwdFile = path.join(absoluteRoot, 'docs', 'absolute-cwd.md');
      const globFile = path.join(absoluteRoot, 'docs', 'absolute-glob.md');
      writeFileSync(path.join(workspacePath, 'docs', 'workspace.md'), 'wrong');
      writeFileSync(cwdFile, 'cwd');
      writeFileSync(globFile, 'glob');

      const cwdResult = await source.observe(
        { globs: ['*.md'], cwd: path.join(absoluteRoot, 'docs') },
        { now: new Date(), workspacePath },
      );
      const globResult = await source.observe(
        { globs: [path.join(absoluteRoot, 'docs', 'absolute-glob.md')] },
        { now: new Date(), workspacePath },
      );

      const cwdNext = cwdResult.nextState as {
        fingerprints: Record<string, string>;
      };
      const globNext = globResult.nextState as {
        fingerprints: Record<string, string>;
      };
      expect(Object.keys(cwdNext.fingerprints).sort()).toEqual(
        [cwdFile, globFile].sort(),
      );
      expect(Object.keys(globNext.fingerprints)).toEqual([globFile]);
    });

    it('reports a distinct no-files-matched outcome for zero-match globs', async () => {
      const workspacePath = makeTempDir();

      const result = await source.observe(
        { globs: ['missing/**/*.md'] },
        { now: new Date(), workspacePath },
      );

      expect(result.observations).toHaveLength(0);
      expect(result.outcome).toBe('no-files-matched');
      expect(result.nextState).toEqual({ fingerprints: {} });
    });
  });

  // Issue #377: a globstar like `docs/**` matches the directory entry `docs/`
  // itself (glob's documented globstar behavior), and the pre-fix source
  // called fs.readFile on it, crashing with an unhandled EISDIR. Directory
  // entries must be filtered out before fingerprinting.
  describe('directory entries in glob matches (issue #377)', () => {
    it('fingerprints only files under docs/**, never the directory itself', async () => {
      const workspacePath = makeTempDir();
      mkdirSync(path.join(workspacePath, 'docs', 'sub'), { recursive: true });
      const topFile = path.join(workspacePath, 'docs', 'readme.md');
      const nestedFile = path.join(workspacePath, 'docs', 'sub', 'nested.md');
      writeFileSync(topFile, 'top');
      writeFileSync(nestedFile, 'nested');

      // The exact repro from the issue: `docs/**` (not `docs/**/*` or
      // `docs/**/*.md`), which is the pattern that matches the `docs/` and
      // `docs/sub/` directory entries in addition to the files.
      const result = await source.observe(
        { globs: ['docs/**'] },
        { now: new Date(), workspacePath },
      );

      const next = result.nextState as { fingerprints: Record<string, string> };
      expect(Object.keys(next.fingerprints).sort()).toEqual(
        [topFile, nestedFile].sort(),
      );
      // Directory paths must never appear as fingerprinted "files".
      expect(next.fingerprints).not.toHaveProperty(
        path.join(workspacePath, 'docs'),
      );
      expect(next.fingerprints).not.toHaveProperty(
        path.join(workspacePath, 'docs', 'sub'),
      );
      expect(result.outcome).toBeUndefined();
    });

    it('reports no-files-matched (not a crash) when a glob matches only a directory', async () => {
      const workspacePath = makeTempDir();
      mkdirSync(path.join(workspacePath, 'empty-dir'), { recursive: true });

      const result = await source.observe(
        { globs: ['empty-dir/**'] },
        { now: new Date(), workspacePath },
      );

      expect(result.observations).toHaveLength(0);
      expect(result.outcome).toBe('no-files-matched');
      expect(result.nextState).toEqual({ fingerprints: {} });
    });

    it('ignores directory entries matched by an ignore glob the same way', async () => {
      const workspacePath = makeTempDir();
      mkdirSync(path.join(workspacePath, 'docs', 'generated'), {
        recursive: true,
      });
      const keptFile = path.join(workspacePath, 'docs', 'readme.md');
      const ignoredFile = path.join(
        workspacePath,
        'docs',
        'generated',
        'out.md',
      );
      writeFileSync(keptFile, 'top');
      writeFileSync(ignoredFile, 'generated');

      const result = await source.observe(
        { globs: ['docs/**'], ignore: ['docs/generated/**'] },
        { now: new Date(), workspacePath },
      );

      const next = result.nextState as { fingerprints: Record<string, string> };
      expect(Object.keys(next.fingerprints)).toEqual([keptFile]);
    });

    // `nodir: true` on globSync is `lstat`-based: a symlink whose target is a
    // directory reports as a symlink (not a directory), so it survives the
    // `nodir` filter and reaches the observe loop, which then `readFile`s the
    // real (directory) target and crashes with EISDIR — the same crash as a
    // plain directory entry, via a different path (e.g. `docs/generated ->
    // ../build/docs`, a common pattern). This must fail before the fix and
    // pass after it.
    it('skips a symlink whose target is a directory, without crashing', async () => {
      const workspacePath = makeTempDir();
      const realDir = path.join(workspacePath, 'real-dir');
      mkdirSync(realDir, { recursive: true });
      const realFile = path.join(realDir, 'nested.md');
      writeFileSync(realFile, 'nested');

      const linkPath = path.join(workspacePath, 'docs', 'link-to-dir');
      mkdirSync(path.join(workspacePath, 'docs'), { recursive: true });
      const topFile = path.join(workspacePath, 'docs', 'readme.md');
      writeFileSync(topFile, 'top');
      symlinkSync(realDir, linkPath, 'dir');

      const result = await source.observe(
        { globs: ['docs/**'] },
        { now: new Date(), workspacePath },
      );

      const next = result.nextState as { fingerprints: Record<string, string> };
      // Only the real file directly under docs/ is fingerprinted; the
      // symlinked directory itself is skipped (glob's `nodir` does not
      // recurse through a symlink-to-directory without `follow: true`, so
      // `real-dir`'s contents are never matched by `docs/**` in the first
      // place — this test asserts observe() doesn't crash on the symlink
      // entry, not that it traverses through it).
      expect(Object.keys(next.fingerprints)).toEqual([topFile]);
      expect(next.fingerprints).not.toHaveProperty(linkPath);
      expect(result.outcome).toBeUndefined();
    });
  });

  // Ergonomic shorthand: a single pattern may be written as a bare string
  // (003 §3 — `globs` accepts a string or an array of strings).
  describe('entries that cannot be read as a file (issue #870)', () => {
    async function baseline(dir: string) {
      const config = { globs: ['**/*'], cwd: dir };
      const first = await source.observe(config, { now: new Date() });
      return async (previousState: unknown = first.nextState) =>
        source.observe(config, { now: new Date(), previousState });
    }

    function kinds(result: { observations: Observation[] }, dir: string) {
      return result.observations
        .map((o) => [
          path.relative(dir, o.objectKey ?? ''),
          (o as { changeKind?: unknown }).changeKind,
        ])
        .sort();
    }

    it('reports a tracked dangling symlink as deleted and keeps watching', async () => {
      const dir = makeTempDir();
      const target = path.join(makeTempDir(), 'target.md');
      writeFileSync(target, 'linked');
      writeFileSync(path.join(dir, 'a.md'), 'one');
      symlinkSync(target, path.join(dir, 'link.md'));
      const observe = await baseline(dir);

      rmSync(target);
      writeFileSync(path.join(dir, 'a.md'), 'two');
      const result = await observe();

      expect(kinds(result, dir)).toEqual([
        ['a.md', 'modified'],
        ['link.md', 'deleted'],
      ]);
      expect((await observe(result.nextState)).observations).toEqual([]);
    });

    it('skips a symlink loop', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.md'), 'one');
      symlinkSync('loop.md', path.join(dir, 'loop.md'));
      const observe = await baseline(dir);

      writeFileSync(path.join(dir, 'a.md'), 'two');

      expect(kinds(await observe(), dir)).toEqual([['a.md', 'modified']]);
    });

    it('reports a tracked file replaced by a socket as deleted', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.md'), 'one');
      writeFileSync(path.join(dir, 's'), 'file');
      const observe = await baseline(dir);

      rmSync(path.join(dir, 's'));
      writeFileSync(path.join(dir, 'a.md'), 'two');
      const server = createServer();
      await new Promise<void>((resolve) => {
        server.listen(path.join(dir, 's'), resolve);
      });
      try {
        expect(kinds(await observe(), dir)).toEqual([
          ['a.md', 'modified'],
          ['s', 'deleted'],
        ]);
      } finally {
        server.close();
      }
    });

    it('skips a FIFO instead of blocking on it', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.md'), 'one');
      execFileSync('mkfifo', [path.join(dir, 'pipe')]);

      const result = await source.observe(
        { globs: ['**/*'], cwd: dir },
        { now: new Date() },
      );

      expect(
        Object.keys(
          (result.nextState as { fingerprints: object }).fingerprints,
        ),
      ).toEqual([path.join(dir, 'a.md')]);
    });

    // Linux file systems accept arbitrary bytes in a name; macOS rejects them.
    it.runIf(process.platform === 'linux')(
      'skips a name that is not valid UTF-8',
      async () => {
        const dir = makeTempDir();
        writeFileSync(path.join(dir, 'a.md'), 'one');
        writeFileSync(
          Buffer.concat([Buffer.from(`${dir}/bad-`), Buffer.from([0xff])]),
          'x',
        );
        const observe = await baseline(dir);

        writeFileSync(path.join(dir, 'a.md'), 'two');

        expect(kinds(await observe(), dir)).toEqual([['a.md', 'modified']]);
      },
    );

    // Root reads a mode-000 file, so the permission error cannot be provoked.
    it.skipIf(process.getuid?.() === 0)(
      'fails the observation on a permission error rather than reporting deleted',
      async () => {
        const dir = makeTempDir();
        writeFileSync(path.join(dir, 'a.md'), 'one');
        const observe = await baseline(dir);

        chmodSync(path.join(dir, 'a.md'), 0o000);

        await expect(observe()).rejects.toThrow('EACCES');
      },
    );

    it('does not count a dangling symlink as a match', async () => {
      const dir = makeTempDir();
      symlinkSync('nowhere', path.join(dir, 'link.md'));

      expect(await hasFileFingerprintMatches({ globs: ['*.md'] }, dir)).toBe(
        false,
      );
    });
  });

  describe('globs string shorthand (003 §3)', () => {
    it('accepts a single glob written as a bare string and detects changes', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'notes.md'), 'hello');

      // Baseline with the string form.
      const baseline = await source.observe(
        { globs: 'notes.md', cwd: dir },
        { now: new Date() },
      );
      expect(baseline.observations).toEqual([]);

      writeFileSync(path.join(dir, 'notes.md'), 'changed');
      const next = await source.observe(
        { globs: 'notes.md', cwd: dir },
        { previousState: baseline.nextState, now: new Date() },
      );
      expect(next.observations).toHaveLength(1);
      expect(next.observations[0]?.changeKind).toBe('modified');
    });

    it('treats the string form identically to a one-element array', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.txt'), 'x');
      const asString = await source.observe(
        { globs: '*.txt', cwd: dir },
        { now: new Date() },
      );
      const asArray = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        { now: new Date() },
      );
      // Same baseline behavior (no observations on first run for both forms).
      expect(asString.observations).toEqual(asArray.observations);
    });

    it('rejects an empty string', async () => {
      await expect(
        source.observe({ globs: '' }, { now: new Date() }),
      ).rejects.toThrow('globs');
    });

    it('rejects an empty array', async () => {
      await expect(
        source.observe({ globs: [] }, { now: new Date() }),
      ).rejects.toThrow('globs');
    });

    it('rejects a non-string, non-array globs value', async () => {
      await expect(
        source.observe({ globs: 42 }, { now: new Date() }),
      ).rejects.toThrow('globs');
    });
  });

  describe('scopeSchema accepts string or array globs (003 §3)', () => {
    it('leaves cadence to the monitor contract', () => {
      const properties = source.scopeSchema['properties'] as Record<
        string,
        unknown
      >;
      expect(properties).not.toHaveProperty('interval');
    });

    it('accepts an array of strings', () => {
      expect(
        validateScope({ globs: ['a.ts', 'b.ts'] }, source.scopeSchema),
      ).toEqual([]);
    });

    it('rejects a number', () => {
      expect(
        validateScope({ globs: 42 }, source.scopeSchema).length,
      ).toBeGreaterThan(0);
    });

    it('rejects an empty array', () => {
      expect(
        validateScope({ globs: [] }, source.scopeSchema).length,
      ).toBeGreaterThan(0);
    });

    it('rejects a blank entry alongside a valid one in the array form', () => {
      expect(
        validateScope({ globs: ['a.ts', '   '] }, source.scopeSchema).length,
      ).toBeGreaterThan(0);
    });
  });

  describe('ignore exclude globs (003 §3)', () => {
    it.each([
      ['string array', ['**/notified-*.txt']],
      ['bare string', '**/notified-*.txt'],
    ] as const)(
      'excludes ignored files from baseline and change detection with ignore as %s',
      async (_label, ignore) => {
        const dir = makeTempDir();
        const watchedFile = path.join(dir, 'notes.txt');
        const ignoredFile = path.join(dir, 'notified-1.txt');
        writeFileSync(watchedFile, 'initial watched');
        writeFileSync(ignoredFile, 'initial ignored');

        const baseline = await source.observe(
          { globs: ['**/*.txt'], ignore, cwd: dir },
          { now: new Date() },
        );

        const baselineState = baseline.nextState as {
          fingerprints: Record<string, string>;
        };
        expect(Object.keys(baselineState.fingerprints)).toEqual([watchedFile]);

        writeFileSync(ignoredFile, 'changed ignored');
        const ignoredChange = await source.observe(
          { globs: ['**/*.txt'], ignore, cwd: dir },
          { previousState: baseline.nextState, now: new Date() },
        );
        expect(ignoredChange.observations).toHaveLength(0);

        writeFileSync(watchedFile, 'changed watched');
        const watchedChange = await source.observe(
          { globs: ['**/*.txt'], ignore, cwd: dir },
          { previousState: ignoredChange.nextState, now: new Date() },
        );
        expect(watchedChange.observations).toHaveLength(1);
        expect(watchedChange.observations[0]?.objectKey).toBe(watchedFile);
        expect(watchedChange.observations[0]?.changeKind).toBe('modified');
      },
    );

    it('accepts ignore as an optional string or string array in the source schema', () => {
      expect(
        validateScope(
          { globs: ['**/*.txt'], ignore: ['**/notified-*.txt'] },
          source.scopeSchema,
        ),
      ).toEqual([]);
      expect(
        validateScope(
          { globs: ['**/*.txt'], ignore: '**/notified-*.txt' },
          source.scopeSchema,
        ),
      ).toEqual([]);
      expect(
        validateScope({ globs: ['**/*.txt'] }, source.scopeSchema),
      ).toEqual([]);
    });
  });

  describe('parseScopeConfig error messages (003 §3)', () => {
    it('reports a dedicated "is required" error when globs is absent', async () => {
      await expect(source.observe({}, { now: new Date() })).rejects.toThrow(
        'scope.globs is required',
      );
    });
  });

  // G3 / 003 §3.4: deletions carry high salience so a band monitor can escalate.
  // Created and descoped observations use the monitor's band floor.
  describe('create, delete, and descope (G3)', () => {
    // changeKind is a first-class typed field on the Observation; the runtime is
    // what copies it into the materialized event's queryScope (tested in core).
    function changeKindOf(obs: { changeKind?: unknown } | undefined): unknown {
      return obs?.changeKind;
    }

    it('emits a created observation when a new file appears after baseline', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.txt'), 'a');
      const baseline = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        { now: new Date('2026-01-15T10:00:00.000Z') },
      );

      writeFileSync(path.join(dir, 'b.txt'), 'b');
      const result = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        {
          previousState: baseline.nextState,
          now: new Date('2026-01-15T10:01:00.000Z'),
        },
      );

      expect(result.observations).toHaveLength(1);
      expect(result.outcome).toBeUndefined();
      const obs = result.observations[0];
      expect(obs?.title).toContain('b.txt');
      expect(changeKindOf(obs)).toBe('created');
      expect(obs?.salience).toBeUndefined();
    });

    it('emits a deleted observation when a tracked file is removed from disk', async () => {
      const dir = makeTempDir();
      const filePath = path.join(dir, 'a.txt');
      writeFileSync(filePath, 'a');
      const baseline = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        { now: new Date('2026-01-15T10:00:00.000Z') },
      );

      rmSync(filePath);
      const result = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        {
          previousState: baseline.nextState,
          now: new Date('2026-01-15T10:01:00.000Z'),
        },
      );

      expect(result.observations).toHaveLength(1);
      const obs = result.observations[0];
      expect(obs?.title).toContain('a.txt');
      expect(changeKindOf(obs)).toBe('deleted');
      expect(obs?.salience).toBe('high');
      expect(obs?.snapshotText).toBeUndefined();
      const next = result.nextState as { fingerprints: Record<string, string> };
      expect(Object.keys(next.fingerprints)).toHaveLength(0);
    });

    it('emits a descoped observation when a tracked file still exists but no longer matches', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.txt'), 'a');
      const baseline = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        { now: new Date('2026-01-15T10:00:00.000Z') },
      );

      // a.txt is still on disk, but the globs no longer match it.
      const result = await source.observe(
        { globs: ['*.md'], cwd: dir },
        {
          previousState: baseline.nextState,
          now: new Date('2026-01-15T10:01:00.000Z'),
        },
      );

      expect(result.observations).toHaveLength(1);
      const obs = result.observations[0];
      expect(obs?.title).toContain('a.txt');
      expect(changeKindOf(obs)).toBe('descoped');
      expect(obs?.salience).toBeUndefined();
      const next = result.nextState as { fingerprints: Record<string, string> };
      expect(Object.keys(next.fingerprints)).toHaveLength(0);
    });

    it('does not emit created/deleted observations on the baseline run', async () => {
      const dir = makeTempDir();
      writeFileSync(path.join(dir, 'a.txt'), 'a');
      writeFileSync(path.join(dir, 'b.txt'), 'b');

      const result = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        { now: new Date() },
      );
      expect(result.observations).toHaveLength(0);
    });
  });

  describe('salience (003 §3.4)', () => {
    it('emits no salience on a modified observation (effective urgency stays at band floor)', async () => {
      const dir = makeTempDir();
      const filePath = path.join(dir, 'a.txt');
      writeFileSync(filePath, 'hello');
      const baseline = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        { now: new Date('2026-01-15T10:00:00.000Z') },
      );

      writeFileSync(filePath, 'world');
      const result = await source.observe(
        { globs: ['*.txt'], cwd: dir },
        {
          previousState: baseline.nextState,
          now: new Date('2026-01-15T10:01:00.000Z'),
        },
      );

      expect(result.observations).toHaveLength(1);
      const obs = result.observations[0];
      expect(obs?.changeKind).toBe('modified');
      expect(obs?.salience).toBeUndefined();
    });
  });

  // Regression: only a genuine "not found" may be read as a deletion. Other stat
  // errors (EACCES, transient IO) must not be misclassified as `deleted`.
  describe('isNotFoundError', () => {
    it('treats ENOENT and ENOTDIR as not-found', () => {
      expect(isNotFoundError({ code: 'ENOENT' })).toBe(true);
      expect(isNotFoundError({ code: 'ENOTDIR' })).toBe(true);
    });

    it('does not treat other errors as not-found', () => {
      expect(isNotFoundError({ code: 'EACCES' })).toBe(false);
      expect(isNotFoundError({ code: 'EPERM' })).toBe(false);
      expect(isNotFoundError(new Error('boom'))).toBe(false);
      expect(isNotFoundError(undefined)).toBe(false);
      expect(isNotFoundError(null)).toBe(false);
    });
  });

  describe('cache isolation', () => {
    it('different configs watching the same file maintain separate baselines', async () => {
      const dir = makeTempDir();
      const filePath = path.join(dir, 'shared.txt');
      writeFileSync(filePath, 'initial');

      const config1 = { globs: ['*.txt'], cwd: dir };
      const config2 = { globs: ['shared.*'], cwd: dir };

      // Baseline for config1
      const baseline1 = await source.observe(config1, { now: new Date() });

      // Modify the file
      writeFileSync(filePath, 'modified');

      // Config2's first poll should be baseline (no observation), not
      // inherit config1's fingerprint and falsely report a change
      const result = await source.observe(config2, { now: new Date() });
      expect(result.observations).toHaveLength(0);

      // Config1 should detect the change since it has a previous baseline
      const result1 = await source.observe(config1, {
        previousState: baseline1.nextState,
        now: new Date(),
      });
      expect(result1.observations).toHaveLength(1);
    });
  });
});

// --- End-to-end escalation proof (issue #151) --------------------------------
//
// A file-fingerprint monitor authored with `urgency: normal..high` over a
// watched directory: deleting the file causes the source to emit
// `salience: 'high'`, and the runtime clamps it to the escalated effective
// urgency `high` within the `normal..high` band. A `modified` change on the
// same band materializes at `normal` (the band floor — no salience emitted).
//
// This proves RANGE urgency is now reachable end-to-end with a bundled source.
//
// Fake timers are used to advance time between ticks so the monitor's 1s
// poll interval (set in the MONITOR.md fixture) is satisfied without real
// wall-clock waiting.
//
// @see docs/specs/003-source-plugins.md §3.4 (file-fingerprint salience policy)
// @see docs/specs/002-runtime-delivery.md §4.1 (clamp formula)
describe('file-fingerprint end-to-end: salience escalation through the runtime (issue #151)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Create a MONITOR.md for file-fingerprint with an explicit throttle notify
   * so the observation emits immediately (avoids the 15s high-urgency debounce
   * settle when we're asserting materialized urgency, not notify timing).
   */
  function createFingerprintMonitorDir(
    rootDir: string,
    watchDir: string,
    urgency: string,
  ): string {
    const monitorDir = path.join(
      rootDir,
      '.claude',
      'monitors',
      'watch-salience',
    );
    mkdirSync(monitorDir, { recursive: true });
    writeFileSync(
      path.join(monitorDir, 'MONITOR.md'),
      `---
name: Watch salience
watch:
  type: file-fingerprint
  globs:
    - '*.txt'
  cwd: ${JSON.stringify(watchDir)}
  interval: '1s'
urgency: ${urgency}
notify:
  strategy: throttle
  suppress-for: 1h
---
When files change, act on it.
`,
      'utf-8',
    );
    return path.join(rootDir, '.claude', 'monitors');
  }

  it('deleted file on a normal..high monitor materializes at urgency: high (escalated)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T10:00:00.000Z'));

    const rootDir = mkdtempSync(path.join(tmpdir(), 'fp-e2e-'));
    tempDirs.push(rootDir);
    const watchDir = mkdtempSync(path.join(tmpdir(), 'fp-e2e-watch-'));
    tempDirs.push(watchDir);

    const watchedFile = path.join(watchDir, 'important.txt');
    writeFileSync(watchedFile, 'content', 'utf-8');

    const monitorsDir = createFingerprintMonitorDir(
      rootDir,
      watchDir,
      'normal..high',
    );

    const db = createDb(':memory:');
    const registry = new SourceRegistry();
    registry.register(source);
    const runtime = new AgentMonitorRuntime(new RuntimeStore(db), registry, [
      claudeCodeAdapter,
    ]);

    const session = runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'claude-fp-e2e-deleted',
        workspacePath: rootDir,
      }),
    );

    // Tick 1: baseline run — stateful source records fingerprints, emits nothing.
    const baselineTick = await runtime.tick(monitorsDir, rootDir);
    expect(baselineTick.emittedEventIds).toHaveLength(0);

    // Advance past the 1s poll interval so the monitor is due on tick 2.
    vi.advanceTimersByTime(2_000);

    // Delete the file — the source will emit salience: 'high' on the next observe().
    rmSync(watchedFile);

    // Tick 2: deleted file → salience: 'high' → clamp('high', 'normal', 'high') = 'high'.
    const deleteTick = await runtime.tick(monitorsDir, rootDir);
    expect(deleteTick.emittedEventIds).toHaveLength(1);

    const unread = runtime.listEvents({
      sessionId: session.id,
      unreadOnly: true,
    });
    expect(unread).toHaveLength(1);
    // clamp(salience:'high', lo:'normal', hi:'high') === 'high' — escalated within band.
    expect(unread[0]?.urgency).toBe('high');
  });

  it('modified file on a normal..high monitor materializes at urgency: normal (band floor, no salience)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T10:00:00.000Z'));

    const rootDir = mkdtempSync(path.join(tmpdir(), 'fp-e2e-'));
    tempDirs.push(rootDir);
    const watchDir = mkdtempSync(path.join(tmpdir(), 'fp-e2e-watch-'));
    tempDirs.push(watchDir);

    const watchedFile = path.join(watchDir, 'content.txt');
    writeFileSync(watchedFile, 'initial', 'utf-8');

    const monitorsDir = createFingerprintMonitorDir(
      rootDir,
      watchDir,
      'normal..high',
    );

    const db = createDb(':memory:');
    const registry = new SourceRegistry();
    registry.register(source);
    const runtime = new AgentMonitorRuntime(new RuntimeStore(db), registry, [
      claudeCodeAdapter,
    ]);

    const session = runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'claude-fp-e2e-modified',
        workspacePath: rootDir,
      }),
    );

    // Tick 1: baseline.
    const baselineTick = await runtime.tick(monitorsDir, rootDir);
    expect(baselineTick.emittedEventIds).toHaveLength(0);

    // Advance past the 1s poll interval so the monitor is due on tick 2.
    vi.advanceTimersByTime(2_000);

    // Modify (not delete) the file — source emits no salience.
    writeFileSync(watchedFile, 'changed', 'utf-8');

    // Tick 2: modified → no salience → clamp(band.lo:'normal', 'normal', 'high') = 'normal'.
    const modifyTick = await runtime.tick(monitorsDir, rootDir);
    expect(modifyTick.emittedEventIds).toHaveLength(1);

    const unread = runtime.listEvents({
      sessionId: session.id,
      unreadOnly: true,
    });
    expect(unread).toHaveLength(1);
    // clamp(salience:undefined → band.lo:'normal', 'normal', 'high') === 'normal' — no escalation.
    expect(unread[0]?.urgency).toBe('normal');
  });
});

// Proof for 003 §2.5 (snapshots-not-diffs): a BUNDLED source returns
// current-state snapshots + its own change-detection state (`nextState`); it
// does NOT pre-diff. The runtime is the sole producer of the delivery diff,
// computed against the consumer's stored baseline (002 §5.2). This drives a real
// bundled source through the real runtime and asserts each half of the contract.
//
// @see docs/specs/003-source-plugins.md §2.5
// @see docs/specs/002-runtime-delivery.md §5.2
describe('file-fingerprint × runtime: snapshots-not-diffs (003 §2.5)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the source returns a current-state snapshot, never a pre-diffed packet', async () => {
    const watchDir = makeTempDir();
    const filePath = path.join(watchDir, 'a.txt');
    writeFileSync(filePath, 'line one\nline two\n', 'utf-8');

    // Baseline run: stateful source records fingerprints, emits nothing.
    const baseline = await source.observe(
      { globs: ['*.txt'], cwd: watchDir },
      { now: new Date() },
    );
    expect(baseline.observations).toHaveLength(0);
    // The source carries its OWN change-detection state forward (§2.4/§2.5):
    // this is not a per-recipient baseline and not a diff.
    expect(baseline.nextState).toBeDefined();

    writeFileSync(filePath, 'line one\nline two CHANGED\n', 'utf-8');
    const next = await source.observe(
      { globs: ['*.txt'], cwd: watchDir },
      { previousState: baseline.nextState, now: new Date() },
    );

    expect(next.observations).toHaveLength(1);
    const obs = next.observations[0];
    // §2.5: the observation is the CURRENT whole-file state, not a delta. The
    // snapshot equals the full current file content — both old and new lines are
    // present, proving it is a snapshot rather than a "what changed" packet.
    expect(obs?.snapshotText).toBe('line one\nline two CHANGED\n');
    expect(obs?.snapshotText).toContain('line one'); // unchanged line still present
    // The source never produces a diff: the Observation contract has no diff
    // field, and the source must not smuggle one into the payload either.
    expect(obs).not.toHaveProperty('diffText');
    expect(obs).not.toHaveProperty('diff');
  });

  it('the runtime — not the source — computes the delivery diff against the baseline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-15T10:00:00.000Z'));

    const rootDir = mkdtempSync(path.join(tmpdir(), 'fp-25-'));
    tempDirs.push(rootDir);
    const watchDir = mkdtempSync(path.join(tmpdir(), 'fp-25-watch-'));
    tempDirs.push(watchDir);

    const watchedFile = path.join(watchDir, 'doc.txt');
    writeFileSync(watchedFile, 'alpha\nbeta\n', 'utf-8');

    const monitorDir = path.join(rootDir, '.claude', 'monitors', 'snap-25');
    mkdirSync(monitorDir, { recursive: true });
    writeFileSync(
      path.join(monitorDir, 'MONITOR.md'),
      `---
name: Snapshot 2.5
watch:
  type: file-fingerprint
  globs:
    - '*.txt'
  cwd: ${JSON.stringify(watchDir)}
  interval: '1s'
urgency: normal
---
When the file changes, act on it.
`,
      'utf-8',
    );
    const monitorsDir = path.join(rootDir, '.claude', 'monitors');

    const db = createDb(':memory:');
    const registry = new SourceRegistry();
    registry.register(source);
    const runtime = new AgentMonitorRuntime(new RuntimeStore(db), registry, [
      claudeCodeAdapter,
    ]);
    const session = runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'claude-snap-25',
        workspacePath: rootDir,
      }),
    );

    // Tick 1: stateful-source baseline. Emits nothing; the runtime has no stored
    // snapshot yet, so nothing to diff.
    await runtime.tick(monitorsDir, rootDir);

    // First change: the source emits the current snapshot. The runtime stores it
    // as the first baseline snapshot for this object. (No prior runtime snapshot
    // existed, so this first materialized event has no diff — the runtime's diff
    // baseline is its OWN snapshot store, distinct from the source's `nextState`.)
    vi.advanceTimersByTime(2_000);
    writeFileSync(watchedFile, 'alpha\nbeta v2\n', 'utf-8');
    await runtime.tick(monitorsDir, rootDir);

    // Second change: the source again emits the current whole-file snapshot; the
    // RUNTIME computes the diff against the snapshot it stored on the first
    // change — the source did not, and cannot, compute this consumer diff.
    vi.advanceTimersByTime(2_000);
    writeFileSync(watchedFile, 'alpha\nbeta v3\n', 'utf-8');
    await runtime.tick(monitorsDir, rootDir);

    const events = runtime.listEvents({ sessionId: session.id });
    expect(events).toHaveLength(2);
    // The latest event carries the runtime-produced diff, computed from the
    // runtime's own stored baseline (the v2 snapshot) against the v3 snapshot.
    const latest = events.find((e) => e.snapshotText === 'alpha\nbeta v3\n');
    expect(latest?.diffText).not.toBeNull();
    expect(latest?.diffText).toContain('v3');
    // … and the snapshot the runtime persisted is the source's current-state
    // whole, verbatim — not a delta.
    expect(latest?.snapshotText).toBe('alpha\nbeta v3\n');
  });
});

describe('hasFileFingerprintMatches', () => {
  it('applies cwd, ignore and directory exclusion as observation does', async () => {
    const dir = makeTempDir();
    mkdirSync(path.join(dir, 'sub', 'target'), { recursive: true });
    symlinkSync(path.join(dir, 'sub', 'target'), path.join(dir, 'sub', 'link'));
    writeFileSync(path.join(dir, 'sub', 'a.log'), 'x');
    const matches = (config: Record<string, unknown>) =>
      hasFileFingerprintMatches(config, dir);

    await expect(matches({ globs: 'sub/*.log' })).resolves.toBe(true);
    await expect(matches({ globs: '*.log', cwd: 'sub' })).resolves.toBe(true);
    await expect(matches({ globs: '*.log' })).resolves.toBe(false);
    await expect(
      matches({ globs: 'sub/*.log', ignore: '**/*.log' }),
    ).resolves.toBe(false);
    await expect(matches({ globs: 'sub/link' })).resolves.toBe(false);
  });
});
