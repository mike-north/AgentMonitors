/** The built command exposes environment evidence in both output formats. */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { doctorTestEnv } from '../doctor-environment.test-support.js';

it('prints environment evidence and structured findings from the built CLI', ({
  onTestFinished,
}) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), 'doctor-environment-'));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');
  writeFileSync(path.join(workspace, 'agentmonitors'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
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
      { cwd: workspace, env: doctorTestEnv(env, ['doctor']), encoding: 'utf8' },
    );
  const text = run([]);
  expect(text.stdout).toContain('Environment:');
  const json = run(['--json']);
  const payload = JSON.parse(json.stdout);
  expect(payload.environment).toMatchObject({
    binary: { pathEntry: null },
    dataRoot: { path: workspace, source: 'env' },
    versions: { cli: expect.any(String), daemon: null },
    findings: expect.any(Array),
  });
});
