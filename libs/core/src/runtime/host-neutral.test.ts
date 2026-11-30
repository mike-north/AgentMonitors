/** The runtime must not depend on a particular host's integration vocabulary. */
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const forbiddenHostName = /codex/i;

function assertHostNeutral(dir: string, files: string[]): void {
  for (const file of files) {
    expect(file).not.toMatch(forbiddenHostName);
    expect(readFileSync(path.join(dir, file), 'utf8'), file).not.toMatch(
      forbiddenHostName,
    );
  }
}

it('rejects a host-specific production filename with neutral contents', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'host-name-'));
  try {
    writeFileSync(path.join(dir, 'CodexSession.ts'), 'export const value = 1;');
    expect(() => assertHostNeutral(dir, ['CodexSession.ts'])).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('detects host names embedded in identifiers and paths', () => {
  for (const value of [
    'codex',
    'codexAdapter',
    'CodexSession',
    'CODEX_THREAD_ID',
    './codex.js',
  ]) {
    expect(forbiddenHostName.test(value)).toBe(true);
  }
});

it('keeps host-specific names out of runtime implementation', () => {
  const dir = fileURLToPath(new URL('.', import.meta.url));
  const files = readdirSync(dir, { recursive: true }).filter(
    (file) =>
      typeof file === 'string' &&
      /\.(?:[cm]?[jt]sx?)$/.test(file) &&
      !/\.(?:test|spec)\./.test(file) &&
      !file.includes('__fixtures__') &&
      !file.includes('test-fixtures'),
  );
  expect(files).toContain('service.ts');
  expect(files.length).toBeGreaterThan(1);
  assertHostNeutral(dir, files);
});
