import { execFile } from 'node:child_process';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const root = fileURLToPath(new URL('../..', import.meta.url));
const git = promisify(execFile);
const gitOptions = { cwd: root, encoding: 'utf8' } as const;

describe('published bin line endings', async () => {
  const workspace = parse(
    readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
  ) as {
    packages: string[];
  };
  const tracked = new Set(
    (await git('git', ['ls-files', '-z'], gitOptions)).stdout
      .split('\0')
      .filter(Boolean),
  );
  const lfPatterns = new Set<string>();
  for (const line of readFileSync(
    path.join(root, '.gitattributes'),
    'utf8',
  ).split(/\r?\n/)) {
    const [, pattern, attributes] =
      /^\s*("(?:\\.|[^"\\])*"|\S+)\s+(.+)$/.exec(line) ?? [];
    const values = attributes?.split(/\s+/);
    if (pattern && values?.includes('text') && values.includes('eol=lf')) {
      lfPatterns.add(pattern);
    }
  }
  const bins = new Set<string>();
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
        bins.add(file);
      }
    }
  }
  expect(
    [...bins].some((file) => tracked.has(file)),
    'Expected at least one tracked published bin',
  ).toBe(true);
  for (const file of bins) {
    it(file, async ({ skip }) => {
      let contents: Buffer;
      if (tracked.has(file)) {
        const literalPath = file.replaceAll(/[[\]*?]/g, '\\$&');
        const exactPatterns = [literalPath, `/${literalPath}`].flatMap(
          (pattern) => [pattern, JSON.stringify(pattern)],
        );
        expect(
          exactPatterns.some((pattern) => lfPatterns.has(pattern)),
          `Add an exact text eol=lf rule to .gitattributes for ${file}`,
        ).toBe(true);
        const { stdout: attrs } = await git(
          'git',
          ['check-attr', '-z', 'text', 'eol', '--', file],
          gitOptions,
        );
        expect(attrs.split('\0').slice(0, 6), file).toEqual([
          file,
          'text',
          'set',
          file,
          'eol',
          'lf',
        ]);
        contents = (
          await git('git', ['cat-file', 'blob', `:${file}`], {
            cwd: root,
            encoding: 'buffer',
            maxBuffer: Infinity,
          })
        ).stdout;
      } else {
        const binPath = path.join(root, file);
        skip(!existsSync(binPath), `Build output is missing: ${file}`);
        contents = readFileSync(binPath);
      }
      expect(
        contents.includes(0x0d),
        `${file} contains a carriage return`,
      ).toBe(false);
    });
  }
});
