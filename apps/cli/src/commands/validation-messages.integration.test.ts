/** `validate` wording and file paths, on the built bundle (005 §3). */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI = path.resolve(__dirname, '../../dist/index.cjs');

describe('validate diagnostics', () => {
  let root: string;
  const files: Record<string, string> = {};

  function monitor(id: string, frontmatter: string): void {
    mkdirSync(path.join(root, id));
    files[id] = path.join(root, id, 'MONITOR.md');
    writeFileSync(files[id], `---\n${frontmatter}\n---\nbody\n`);
  }

  function run(...args: string[]) {
    return spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8',
      env: { ...process.env, HOME: root, XDG_DATA_HOME: root },
    });
  }

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'am-messages-'));
    monitor('argv', 'watch:\n  type: command-poll\n  command: git status');
    monitor('yaml', 'watch:\n  type: command-poll\n  command: [git');
    monitor('nowatch', 'name: No watch');
    monitor('source', 'watch:\n  type: nope');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('lists each invalid monitor with its file path (text)', () => {
    const { stdout, status } = run('validate', root);
    expect(status).toBe(1);
    for (const file of Object.values(files)) {
      expect(stdout).toContain(`    file: ${file}`);
    }
    expect(stdout).toContain('argv: watch.command: expected array');
    expect(stdout).toContain('["sh", "-c", "…"] for a pipeline');
    expect(stdout).toContain(`frontmatter at ${String(files['yaml'])}:5:`);
    expect(stdout).toContain('nowatch: watch: a watch block is required');
    expect(stdout).toContain('source: watch.type: Unknown source "nope"');
  });

  it('adds the file path without changing filePath (json)', () => {
    const output = JSON.parse(
      run('validate', root, '--format', 'json').stdout,
    ) as { errors: { filePath: string; file: string }[] };
    expect(
      Object.fromEntries(output.errors.map((e) => [e.filePath, e.file])),
    ).toStrictEqual(files);
  });
});
