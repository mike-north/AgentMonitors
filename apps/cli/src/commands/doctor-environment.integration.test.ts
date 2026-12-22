/** The built command exposes environment evidence in both output formats. */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  cpSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';

it('prints environment evidence and structured findings from the built CLI', ({
  onTestFinished,
}) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'doctor-environment-'));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
  const entry = path.join(workspace, 'agentmonitors');
  const otherCli = path.join(workspace, 'other-cli.cjs');
  writeFileSync(
    otherCli,
    'throw new Error("Doctor must not execute the PATH entry");\n',
  );
  writeFileSync(
    entry,
    `#!/bin/sh\nexec "${process.execPath}" "${otherCli}" "$@"\n`,
    {
      mode: 0o755,
    },
  );
  const env = {
    ...process.env,
    PATH: workspace,
    HOME: workspace,
    XDG_DATA_HOME: workspace,
    AGENTMONITORS_DB: path.join(workspace, 'test.db'),
  };
  const run = (args: string[]) =>
    spawnSync(
      process.execPath,
      [cli, 'doctor', '--workspace', workspace, ...args],
      { cwd: workspace, env, encoding: 'utf8' },
    );
  const text = run([]);
  expect(text.stdout).toContain('Environment:');
  expect(text.stdout).toContain('Warning [binary-wrapper]');
  expect(text.stdout).toContain(otherCli);
  expect(text.stdout).toContain('Adjust PATH');
  const json = run(['--json']);
  const payload = JSON.parse(json.stdout);
  expect(payload.environment).toMatchObject({
    binary: { pathEntry: entry },
    dataRoot: { path: workspace, source: 'env' },
    versions: { cli: expect.any(String), daemon: null },
    findings: expect.arrayContaining([
      expect.objectContaining({
        code: 'binary-wrapper',
        detail: expect.stringContaining(otherCli),
        remediation: expect.stringContaining('Adjust PATH'),
      }),
    ]),
  });
});

it('accepts the published launcher and flags one that runs another CLI (issue #841)', ({
  onTestFinished,
}) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'doctor-launcher-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
  const published = path.resolve(import.meta.dirname, '../../../agentmonitors');
  // The global install layout: PATH symlinks to the launcher package, which
  // resolves @agentmonitors/cli from its own node_modules.
  const install = (name: string) => {
    const launcher = path.join(root, name, 'lib/node_modules/agentmonitors');
    mkdirSync(path.join(launcher, 'node_modules/@agentmonitors'), {
      recursive: true,
    });
    cpSync(path.join(published, 'bin'), path.join(launcher, 'bin'), {
      recursive: true,
    });
    cpSync(
      path.join(published, 'package.json'),
      path.join(launcher, 'package.json'),
    );
    const bin = path.join(root, name, 'bin');
    mkdirSync(bin);
    symlinkSync(
      path.join(launcher, 'bin/agentmonitors.cjs'),
      path.join(bin, 'agentmonitors'),
    );
    return {
      bin,
      dependency: path.join(launcher, 'node_modules/@agentmonitors/cli'),
    };
  };
  const matching = install('matching');
  symlinkSync(path.resolve(import.meta.dirname, '../..'), matching.dependency);
  const other = install('other');
  mkdirSync(path.join(other.dependency, 'dist'), { recursive: true });
  writeFileSync(path.join(other.dependency, 'dist/index.cjs'), '');
  const findings = (bin: string) => {
    const result = spawnSync(
      process.execPath,
      [cli, 'doctor', '--workspace', root, '--json'],
      {
        cwd: root,
        env: { ...process.env, PATH: bin, HOME: root, XDG_DATA_HOME: root },
        encoding: 'utf8',
      },
    );
    const payload = JSON.parse(result.stdout) as {
      environment: { findings: { code: string; detail: string }[] };
    };
    return payload.environment.findings.filter(
      ({ code }) => code === 'binary-wrapper',
    );
  };

  // A shell wrapper that execs the published launcher is judged the same way.
  const wrap = (name: string) => {
    const bin = path.join(root, `${name}-shell`);
    mkdirSync(bin);
    const entry = path.join(
      root,
      name,
      'lib/node_modules/agentmonitors/bin/agentmonitors.cjs',
    );
    writeFileSync(
      path.join(bin, 'agentmonitors'),
      `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`,
      { mode: 0o755 },
    );
    return bin;
  };

  expect(findings(matching.bin)).toEqual([]);
  expect(findings(wrap('matching'))).toEqual([]);
  expect(findings(wrap('other'))).toEqual([
    expect.objectContaining({
      detail: expect.stringContaining('which runs'),
    }),
  ]);
  expect(findings(other.bin)).toEqual([
    expect.objectContaining({
      detail: expect.stringContaining(
        path.join('other', 'lib/node_modules/agentmonitors/node_modules'),
      ),
    }),
  ]);
}, 30_000);

it('diagnoses an uncreatable data root without creating state (issue #799)', ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'doctor-no-share-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
  const workspace = path.join(home, 'project');
  mkdirSync(workspace);
  // `mkdir -p` through a dangling symlink fails with a bare ENOENT.
  const link = path.join(home, '.local');
  symlinkSync(path.join(home, 'missing'), link);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env['XDG_DATA_HOME'];
  delete env['AGENTMONITORS_DB'];
  delete env['AGENTMONITORS_SOCKET'];
  const run = (args: string[]) =>
    spawnSync(
      process.execPath,
      [cli, 'doctor', '--workspace', workspace, ...args],
      { cwd: workspace, env, encoding: 'utf8' },
    );

  const text = run([]);
  expect(text.stderr).not.toContain('ENOENT');
  expect(text.stdout).toContain('Error [database-path-unusable]');
  expect(text.stdout).toContain(`${link} is a symbolic link`);
  expect(text.stdout).toMatch(/✗ database-path-unusable/);
  expect(text.stdout).toContain('Summary:');
  expect(text.status).toBe(1);

  const json = JSON.parse(run(['--json']).stdout);
  expect(json.error).toBeUndefined();
  expect(json.environment.findings).toContainEqual(
    expect.objectContaining({ code: 'database-path-unusable' }),
  );
  expect(existsSync(path.join(home, 'missing'))).toBe(false);
});

it('leaves a missing data root uncreated while reporting (issue #799)', ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'doctor-fresh-home-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
  const workspace = path.join(home, 'project');
  mkdirSync(workspace);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
  delete env['XDG_DATA_HOME'];
  delete env['AGENTMONITORS_DB'];
  delete env['AGENTMONITORS_SOCKET'];
  const result = spawnSync(
    process.execPath,
    [cli, 'doctor', '--workspace', workspace],
    { cwd: workspace, env, encoding: 'utf8' },
  );
  expect(result.stderr).not.toContain('ENOENT');
  expect(result.stdout).toContain('Summary:');
  expect(result.stdout).not.toContain('database-path-unusable');
  expect(existsSync(path.join(home, '.local'))).toBe(false);
});

it('reports a dangling database symlink as a failed check (issue #799)', ({
  onTestFinished,
}) => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'doctor-dangling-db-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
  const workspace = path.join(home, 'project');
  mkdirSync(workspace);
  const db = path.join(home, 'inbox.db');
  symlinkSync(path.join(home, 'gone', 'inbox.db'), db);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    XDG_DATA_HOME: home,
    AGENTMONITORS_DB: db,
  };
  delete env['AGENTMONITORS_SOCKET'];
  const result = spawnSync(
    process.execPath,
    [cli, 'doctor', '--workspace', workspace],
    { cwd: workspace, env, encoding: 'utf8' },
  );
  expect(result.stderr).not.toContain('ENOENT');
  expect(result.stdout).toContain(`${db} is a symbolic link`);
  expect(result.stdout).toMatch(/✗ database-path-unusable/);
  expect(result.stdout).toContain('Summary:');
  expect(result.status).toBe(1);
});
