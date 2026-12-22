import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isVerifyScratchObjectKey } from '@agentmonitors/core';
import { resolveTriggerTarget } from './verify-trigger-path.js';

const base = path.resolve('/ws');
const token = '0a1b2c3d4e5f';
const marker = `agentmonitors-verify-${token}`;

const resolve = (globs: string[], ignore: string[] = []) =>
  resolveTriggerTarget(globs, ignore, base, token);

describe('resolveTriggerTarget (#839)', () => {
  it.each([
    ['*.md', `${marker}.md`],
    ['*.config.ts', `${marker}.config.ts`],
    ['*.test.js', `${marker}.test.js`],
    ['foo-*.md', `foo-${marker}.md`],
    ['*_test.go', `${marker}_test.go`],
    ['.*.yml', `.${marker}.yml`],
    ['docs/notes/*.md', `docs/notes/${marker}.md`],
    ['docs/**/*.txt', `docs/${marker}.txt`],
    ['src/**', `src/${marker}`],
    ['*.{md,txt}', `${marker}.md`],
    ['{a,b}/*.md', `a/${marker}.md`],
    ['src/*.[jt]s', `src/${marker}.js`],
    ['[0-9]*.log', `0${marker}.log`],
  ])('derives a matching scratch path for %s', (glob, expected) => {
    const target = resolve([glob]);
    expect(target).toEqual({
      kind: 'scratch',
      path: path.join(base, expected),
    });
    expect(isVerifyScratchObjectKey(target?.path ?? '')).toBe(true);
  });

  it.each(['data-*/report.md', 'file-?.md', 'data-[0-9].json', '*/notes/*.md'])(
    'returns null when no scratch path can match %s',
    (glob) => {
      expect(resolve([glob])).toBeNull();
    },
  );

  it('honours the ignore list, moving to the next glob if it can', () => {
    expect(resolve(['*.md'], ['*.md'])).toBeNull();
    expect(resolve(['logs/*.txt'], ['logs/**'])).toBeNull();
    expect(resolve(['*.md', '*.txt'], ['*.md'])).toEqual({
      kind: 'scratch',
      path: path.join(base, `${marker}.txt`),
    });
  });

  it('uses the watched file when every glob is literal, unless ignored', () => {
    expect(resolve(['notes.md'])).toEqual({
      kind: 'literal',
      path: path.join(base, 'notes.md'),
    });
    expect(resolve(['notes.md'], ['*.md'])).toBeNull();
  });
});
