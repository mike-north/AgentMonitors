/** Author-facing monitor validation wording (004 §2.2). */
import { describe, expect, it } from 'vitest';
import { parseMonitor } from '../parser/parse-monitor.js';
import { validateWatchScope } from './validate-scope.js';

const filePath = '/work/monitors/example/MONITOR.md';

function parseError(frontmatter: string): string {
  const result = parseMonitor(`---\n${frontmatter}\n---\nbody\n`, filePath);
  if (result.ok) throw new Error('expected a parse error');
  return result.error;
}

const scopeSchema = {
  type: 'object',
  properties: {
    command: { type: 'array', items: { type: 'string' } },
    globs: {
      oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
    },
    method: { enum: ['GET', 'POST'] },
    port: { type: 'integer' },
    token: { type: 'array' },
  },
  required: ['command'],
};

describe('watch config messages', () => {
  it('names the YAML path, echoes the value and gives an argv fix', () => {
    expect(
      validateWatchScope({ command: 'git status' }, scopeSchema),
    ).toStrictEqual([
      'watch.command: expected array, got string "git status". Use an argv array, e.g. ["git", "status"], or ["sh", "-c", "…"] for a pipeline.',
    ]);
  });

  it('indexes list elements and omits the misleading alternative-type error', () => {
    expect(
      validateWatchScope({ command: ['a'], globs: ['a', 2] }, scopeSchema),
    ).toStrictEqual([
      'watch.globs[1]: expected string, got number 2. Quote the value to make it a string.',
    ]);
  });

  it('names every accepted type when no alternative matches', () => {
    expect(
      validateWatchScope({ command: ['a'], globs: 42 }, scopeSchema),
    ).toStrictEqual([
      'watch.globs: expected string or array, got number 42. Use a list, e.g. ["…"].',
    ]);
  });

  it('names missing fields, enum choices and numeric fixes', () => {
    expect(
      validateWatchScope({ method: 'PUT', port: '80' }, scopeSchema),
    ).toStrictEqual([
      'watch.command: required field is missing.',
      'watch.method: must be one of "GET", "POST" (got "PUT")',
      'watch.port: expected integer, got string "80". Write a number without quotes.',
    ]);
  });

  it('names an unknown field by its full path', () => {
    expect(
      validateWatchScope(
        { typo: true },
        { type: 'object', additionalProperties: false },
      ),
    ).toStrictEqual(['watch.typo: unknown field.']);
  });

  it.each([
    ['a credential field', { token: 'abc123' }],
    ['a credential-like value', { command: 'curl -H "Bearer abc123"' }],
    ['a long value', { command: `echo ${'abc123'.repeat(20)}` }],
    ['a GitHub token', { command: 'curl ghp_abc123' }],
    ['a fine-grained GitHub token', { command: 'github_pat_abc123' }],
    ['a GitLab token', { command: 'glpat-abc123' }],
    ['an sk- key', { command: 'run sk-abc123' }],
    ['a Slack token', { command: 'xoxb-abc123' }],
    ['an AWS access key id', { command: 'AKIAABCDEFGHIJabc123'.toUpperCase() }],
    ['a JWT', { command: 'eyJabc123.eyJabc123' }],
    ['an opaque bare token', { command: 'curl abc123abc123abc123abc123' }],
    ['a base64 secret', { command: 'abc123Ab/abc123Cd+abc123Ef/abc123Gh' }],
  ])('does not echo %s', (_name, scope) => {
    const errors = validateWatchScope(
      { command: ['a'], ...scope },
      scopeSchema,
    ).join('; ');
    expect(errors).toContain('expected array, got string.');
    expect(errors.toLowerCase()).not.toContain('abc123');
  });

  it('still echoes ordinary hyphenated words and paths', () => {
    for (const command of ['task-runner --watch', 'ls src/components/v2']) {
      expect(validateWatchScope({ command }, scopeSchema).join()).toContain(
        `got string "${command}".`,
      );
    }
  });

  it('keeps a false-subschema failure next to an unknown field', () => {
    expect(
      validateWatchScope(
        { legacy: 1, nested: { typo: 2 } },
        {
          type: 'object',
          properties: {
            legacy: false,
            nested: { type: 'object', additionalProperties: false },
          },
        },
      ),
    ).toStrictEqual([
      'watch.legacy: False boolean schema (got 1)',
      'watch.nested.typo: unknown field.',
    ]);
  });

  it('does not call a declared or schema-checked field unknown', () => {
    expect(
      validateWatchScope(
        { port: '80' },
        {
          type: 'object',
          properties: { port: { type: 'integer' } },
          additionalProperties: false,
        },
      ),
    ).toStrictEqual([
      'watch.port: expected integer, got string "80". Write a number without quotes.',
    ]);
    expect(
      validateWatchScope(
        { extra: 5 },
        { type: 'object', additionalProperties: { type: 'string' } },
      ),
    ).toStrictEqual([
      'watch.extra: expected string, got number 5. Quote the value to make it a string.',
    ]);
  });
});

describe('frontmatter messages', () => {
  it('says a watch block is required and shows an example', () => {
    expect(parseError('name: Example')).toBe(
      'watch: a watch block is required, e.g. watch: { type: file-fingerprint, globs: ["src/**"] }',
    );
  });

  it.each([
    ['- a\n- b', 'a list'],
    ['just text', 'a string'],
  ])('asks for a mapping when the frontmatter is %j', (yaml, got) => {
    expect(parseError(yaml)).toBe(
      `frontmatter: expected a mapping of "key: value" lines, got ${got}.`,
    );
  });

  it('names nested paths and echoes the value', () => {
    const error = parseError(
      'watch: { type: x }\ncadence: { interval: 5 }\nnotify: { strategy: nope }\ntags: a\nshape: { derive: [{ name: a }] }',
    );
    expect(error).toContain('cadence.interval: expected string, got number 5.');
    expect(error).toMatch(/notify\.strategy: .*\(got "nope"\)/);
    expect(error).toContain('tags: expected array, got string "a". Use a list');
    expect(error).toContain('shape.derive[0].when: required field is missing.');
  });

  it('asks for one cadence form when the block picks neither', () => {
    expect(parseError('watch: { type: x }\ncadence: {}')).toContain(
      'cadence: set either "interval" or "cron"',
    );
  });

  it('reports the file, line, column and parser reason for bad YAML, every time', () => {
    const content = '---\nwatch:\n  type: x\n   bad: : y\n---\nbody\n';
    // Parsed twice: a cached parse must not turn broken YAML into "no watch".
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = parseMonitor(content, filePath);
      expect(result.ok ? '' : result.error).toMatch(
        /^Failed to parse YAML frontmatter at \/work\/monitors\/example\/MONITOR\.md:4:\d+: \S.+/,
      );
    }
  });
});
