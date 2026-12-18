import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectEnvironment,
  databasePathProblem,
  directoryCreationProblem,
  environmentSystem,
  lookupExecutable,
  renderEnvironment,
} from './doctor-environment.js';
import { resolveDataRootInfo } from './workspace-paths.js';

/** An ordinary installation and durable workspace, independent of the host. */
const clean = {
  argv: ['/usr/bin/node', '/opt/agentmonitors/dist/index.cjs'],
  env: { PATH: '/opt/bin', HOME: '/home/user' },
  dataRoot: { path: '/home/user/.local/share', source: 'default' as const },
  localState: {
    enabled: true,
    socket: '/home/user/.local/share/socket',
    db: '/home/user/.local/share/db',
  },
  cliVersion: '1.0.0',
  daemonVersion: '1.0.0',
  channelVersion: undefined,
  tempRoots: ['/tmp'],
  readFile: (_path: string) => '#!/usr/bin/env node\n',
  realpath: (value: string) => value,
  lookup: (_name: string, _path: string) => '/opt/agentmonitors/dist/index.cjs',
};

describe('environment report', () => {
  it('records data root provenance where it is resolved', () => {
    expect(
      resolveDataRootInfo({ XDG_DATA_HOME: '/custom' }, '/home/user'),
    ).toEqual({ path: '/custom', source: 'env' });
    expect(resolveDataRootInfo({}, '/home/user')).toEqual({
      path: '/home/user/.local/share',
      source: 'default',
    });
  });
  it.each([
    [
      'binary-wrapper',
      {
        lookup: () => '/opt/bin/agentmonitors',
        readFile: () => '#!/bin/sh\nexec node "/other/dist/index.cjs" "$@"\n',
      },
    ],
    [
      'data-root-temporary',
      { dataRoot: { path: '/tmp/sandbox', source: 'env' as const } },
    ],
    ['local-path-mismatch', { localState: { enabled: true, db: '/other/db' } }],
    ['daemon-version-mismatch', { daemonVersion: '0.9.0' }],
    [
      'daemon-db-mismatch',
      {
        dbPath: '/home/user/.local/share/new.db',
        daemonDbPath: '/home/user/.local/share/old.db',
      },
    ],
    ['database-temporary', { dbPath: '/tmp/actual.db' }],
  ])('reports %s with a repair in text and JSON', (name, change) => {
    const report = collectEnvironment({ ...clean, ...change });
    const finding = report.findings.find((item) => item.code === name);
    expect(finding?.remediation).toBeTruthy();
    expect(renderEnvironment(report)).toContain(name);
    expect(renderEnvironment(report)).toContain(finding?.remediation);
    expect(JSON.parse(JSON.stringify(report)).findings).toContainEqual(finding);
  });

  it('reports no findings for a consistent installation in text and JSON', () => {
    const report = collectEnvironment(clean);
    expect(report.findings).toEqual([]);
    expect(renderEnvironment(report)).toContain('Environment');
    expect(JSON.parse(JSON.stringify(report)).findings).toEqual([]);
  });

  it('does not report a mismatch when an older daemon omits its version', () => {
    expect(
      collectEnvironment({ ...clean, daemonVersion: undefined }).findings,
    ).toEqual([]);
  });

  it('accepts the derived short socket when the workspace root exceeds the socket limit', () => {
    const report = collectEnvironment({
      ...clean,
      localState: { enabled: true, socket: '/tmp/private/derived.sock' },
      derivedSocket: '/tmp/private/derived.sock',
      socketPath: '/tmp/private/derived.sock',
    });
    expect(report.findings).toEqual([]);
  });

  it('identifies a daemon running from another root or installation', () => {
    const report = collectEnvironment({
      ...clean,
      daemonBinary: '/other/cli',
      daemonDataRoot: '/other/data',
    });
    expect(report.findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining([
        'daemon-binary-mismatch',
        'daemon-root-mismatch',
      ]),
    );
    expect(renderEnvironment(report)).toContain('/other/data');
  });

  it.each([
    '#!/bin/sh\nexec node "/opt/agentmonitors/dist/index.cjs" "$@"\n',
    '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../agentmonitors/dist/index.cjs" "$@"\n',
    '#!/bin/sh\nexit 1\n',
  ])(
    'does not infer a different installation from a shell entry: %j',
    (script) => {
      const report = collectEnvironment({
        ...clean,
        lookup: () => '/opt/bin/agentmonitors',
        readFile: () => script,
      });
      expect(report.findings).toEqual([]);
    },
  );

  it('reports an explicit environment override even when the wrapper forwards to this CLI', () => {
    const report = collectEnvironment({
      ...clean,
      lookup: () => '/opt/bin/agentmonitors',
      readFile: () =>
        '#!/bin/sh\nexport XDG_DATA_HOME="/other data"\nexec node "/opt/agentmonitors/dist/index.cjs" "$@"\n',
    });
    expect(report.findings).toContainEqual(
      expect.objectContaining({
        code: 'binary-wrapper',
        detail: expect.stringContaining('XDG_DATA_HOME'),
      }),
    );
  });

  it('resolves an existing alias behind multiple missing path components', ({
    onTestFinished,
  }) => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'doctor-ancestor-'));
    onTestFinished(() => rmSync(fixture, { recursive: true, force: true }));
    const temp = path.join(fixture, 'temp');
    mkdirSync(temp);
    const alias = path.join(fixture, 'alias');
    symlinkSync(temp, alias);
    const root = path.join(alias, 'missing', 'data');
    const report = collectEnvironment({
      ...clean,
      dataRoot: { path: root, source: 'env' },
      localState: { enabled: true },
      tempRoots: [temp],
      realpath: environmentSystem.realpath,
    });
    expect(report.findings.map(({ code }) => code)).toEqual([
      'data-root-temporary',
    ]);
  });

  it('does not compare an in-memory database name as a filesystem path', () => {
    const report = collectEnvironment({
      ...clean,
      dbPath: ':memory:',
      daemonDbPath: path.resolve(':memory:'),
    });
    expect(report.findings.map(({ code }) => code)).toContain(
      'daemon-db-mismatch',
    );
  });

  it('skips a directory on PATH and follows an executable symlink', ({
    onTestFinished,
  }) => {
    const fixture = mkdtempSync(path.join(tmpdir(), 'doctor-path-'));
    onTestFinished(() => rmSync(fixture, { recursive: true, force: true }));
    const first = path.join(fixture, 'first');
    const second = path.join(fixture, 'second');
    mkdirSync(path.join(first, 'agentmonitors'), { recursive: true });
    mkdirSync(second);
    const target = path.join(fixture, 'cli');
    writeFileSync(target, '#!/usr/bin/env node\n', { mode: 0o755 });
    const bin = path.join(second, 'agentmonitors');
    symlinkSync(target, bin);
    expect(
      lookupExecutable('agentmonitors', [first, second].join(path.delimiter)),
    ).toBe(bin);
  });

  it('names a database path that cannot be opened or created and fails on it', () => {
    const report = collectEnvironment({
      ...clean,
      dbPath: '/home/user/.local/share/agentmonitors/inbox.db',
      databaseProblem: (dbPath) =>
        dbPath === '/home/user/.local/share/agentmonitors/inbox.db'
          ? '/home/user/.local is a symbolic link to /missing, which does not exist'
          : 'unexpected path',
    });
    expect(report.findings).toContainEqual({
      code: 'database-path-unusable',
      detail:
        'Database /home/user/.local/share/agentmonitors/inbox.db cannot be opened or created: /home/user/.local is a symbolic link to /missing, which does not exist.',
      remediation: expect.stringContaining('AGENTMONITORS_DB'),
    });
    expect(renderEnvironment(report)).toContain(
      'Error [database-path-unusable]',
    );
  });

  it('does not inspect a directory for an in-memory database', () => {
    const report = collectEnvironment({
      ...clean,
      dbPath: ':memory:',
      databaseProblem: () => 'should not be asked',
    });
    expect(report.findings).toEqual([]);
  });
});

describe('directoryCreationProblem', () => {
  const fixture = (onTestFinished: (fn: () => void) => void): string => {
    const dir = mkdtempSync(path.join(tmpdir(), 'doctor-mkdir-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
  };

  it('accepts an existing directory and missing levels under one', ({
    onTestFinished,
  }) => {
    const root = fixture(onTestFinished);
    expect(directoryCreationProblem(root)).toBeUndefined();
    expect(
      directoryCreationProblem(path.join(root, 'share', 'agentmonitors')),
    ).toBeUndefined();
  });

  it('names a dangling symlink, which mkdir -p reports as a bare ENOENT', ({
    onTestFinished,
  }) => {
    const root = fixture(onTestFinished);
    const link = path.join(root, '.local');
    const missing = path.join(root, 'missing');
    symlinkSync(missing, link);
    expect(
      directoryCreationProblem(path.join(link, 'share', 'agentmonitors')),
    ).toBe(`${link} is a symbolic link to ${missing}, which does not exist`);
  });

  it('follows a symlink to an existing directory', ({ onTestFinished }) => {
    const root = fixture(onTestFinished);
    mkdirSync(path.join(root, 'real'));
    symlinkSync(path.join(root, 'real'), path.join(root, 'alias'));
    expect(
      directoryCreationProblem(path.join(root, 'alias', 'share')),
    ).toBeUndefined();
  });

  it('names a file standing in the path', ({ onTestFinished }) => {
    const root = fixture(onTestFinished);
    const file = path.join(root, 'share');
    writeFileSync(file, '');
    expect(directoryCreationProblem(path.join(file, 'agentmonitors'))).toBe(
      `${file} is not a directory`,
    );
  });
});

describe('databasePathProblem', () => {
  it('accepts an existing file and a missing file in a creatable directory', ({
    onTestFinished,
  }) => {
    const root = mkdtempSync(path.join(tmpdir(), 'doctor-db-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const db = path.join(root, 'inbox.db');
    expect(databasePathProblem(path.join(root, 'new', 'inbox.db'))).toBe(
      undefined,
    );
    writeFileSync(db, '');
    expect(databasePathProblem(db)).toBeUndefined();
  });

  it('names a database file that is a dangling symlink', ({
    onTestFinished,
  }) => {
    const root = mkdtempSync(path.join(tmpdir(), 'doctor-db-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const db = path.join(root, 'inbox.db');
    const missing = path.join(root, 'gone.db');
    symlinkSync(missing, db);
    expect(databasePathProblem(db)).toBe(
      `${db} is a symbolic link to ${missing}, which does not exist`,
    );
  });
});
