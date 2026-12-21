import { execFile } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../..', import.meta.url));
const git = promisify(execFile);

it('forces LF checkouts for every committed published bin', async () => {
  const workspace = parse(
    readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
  ) as {
    packages: string[];
  };
  const tracked = new Set(
    (
      await git('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    ).stdout
      .split('\0')
      .filter(Boolean),
  );
  const bins: string[] = [];
  for (const pattern of workspace.packages) {
    for (const manifestPath of globSync(`${pattern}/package.json`, {
      cwd: root,
    })) {
      const manifest = JSON.parse(
        readFileSync(path.join(root, manifestPath), 'utf8'),
      ) as {
        private?: boolean;
        bin?: string | Record<string, string>;
      };
      if (manifest.private || !manifest.bin) continue;
      const entries =
        typeof manifest.bin === 'string'
          ? [manifest.bin]
          : Object.values(manifest.bin);
      for (const entry of entries) {
        const file = path.posix.normalize(
          path.posix.join(
            path.posix.dirname(manifestPath.replaceAll('\\', '/')),
            entry.replaceAll('\\', '/'),
          ),
        );
        if (tracked.has(file)) bins.push(file);
      }
    }
  }
  expect(bins.length).toBeGreaterThan(0);
  for (const file of bins) {
    const result = (
      await git('git', ['check-attr', '-z', 'eol', '--', file], {
        cwd: root,
        encoding: 'utf8',
      })
    ).stdout.split('\0');
    expect(result.slice(0, 3), file).toEqual([file, 'eol', 'lf']);
  }
});
