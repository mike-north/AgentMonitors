/** The built command exposes environment evidence in both output formats. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
