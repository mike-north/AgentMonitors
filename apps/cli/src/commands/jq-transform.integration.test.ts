/**
 * `payload.transform.language: jq` through the built artifacts.
 *
 * Vitest's module interop unwraps a CommonJS `exports.default`, so only Node
 * loading `dist` shows whether the jq factory is really callable.
 *
 * @see ../../../../docs/specs/002-runtime-delivery.md §1.1.6
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const CLI_PATH = path.resolve(__dirname, '../../dist/index.cjs');
const CORE_DIST = path.resolve(__dirname, '../../../../libs/core/dist');

describe('jq payload transforms in the built artifacts (#868)', () => {
  let root: string;

  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'agentmonitors-jq-'));
    mkdirSync(path.join(root, 'monitors', 'sets'), { recursive: true });
    writeFileSync(path.join(root, 'sets.json'), '{"sets":[]}\n');
    writeFileSync(
      path.join(root, 'monitors', 'sets', 'MONITOR.md'),
      [
        '---',
        'watch:',
        '  type: file-fingerprint',
        '  globs: [sets.json]',
        'urgency: normal',
        'payload:',
        '  form: structured',
        '  transform:',
        '    language: jq',
        "    expression: '.sets | map({weight: .weight, reps: .reps, rpe: .rpe})'",
        '---',
        'Review the sets.',
        '',
      ].join('\n'),
    );
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('`validate` in the built CLI accepts the 001 §5.2 expression', () => {
    const result = spawnSync(
      process.execPath,
      [CLI_PATH, 'validate', path.join(root, 'monitors')],
      { cwd: root, encoding: 'utf8' },
    );

    expect(result.stdout + result.stderr).not.toContain('malformed jq');
    expect(result.status).toBe(0);
  });

  it.each([
    ['ESM', 'index.js', 'module'],
    ['CommonJS', 'index.cjs', 'commonjs'],
  ])('the built %s core evaluates a jq transform', (_label, file, type) => {
    const entry = path.join(CORE_DIST, file);
    const load =
      type === 'module'
        ? `import { applyPayloadTransform } from ${JSON.stringify(`file://${entry}`)};`
        : `const { applyPayloadTransform } = require(${JSON.stringify(entry)});`;
    const result = spawnSync(
      process.execPath,
      [
        `--input-type=${type}`,
        '-e',
        `${load}
const outcome = applyPayloadTransform(
  { sets: [{ weight: 100, reps: 5, rpe: 8, note: 'x' }] },
  { language: 'jq', expression: '.sets | map({weight: .weight})' },
);
process.stdout.write(JSON.stringify(outcome));`,
      ],
      { cwd: root, encoding: 'utf8' },
    );

    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      delivered: true,
      value: [{ weight: 100 }],
    });
  });
});
