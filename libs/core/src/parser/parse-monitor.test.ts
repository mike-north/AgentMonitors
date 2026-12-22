import { describe, expect, it } from 'vitest';
import { parseMonitor } from './parse-monitor.js';

const yaml = String.raw;

const validContent = yaml`---
name: GitHub PR review monitor
watch:
  type: api-poll
  url: "https://api.github.com/repos/my-org/my-repo/pulls"
  interval: 5m
urgency: normal
notify:
  strategy: debounce
  settle-for: 5m
tags: [github, review]
---

When new PR reviews are detected, summarize them and add a todo item to address feedback.
`;

const minimalContent = yaml`---
name: File watcher
watch:
  type: file-fingerprint
  globs:
    - "**/*.ts"
urgency: high
---

Check the modified files and report changes.
`;

describe('parseMonitor', () => {
  it.each([
    ['', false],
    ['wake-on-delivery: true\n', true],
    ['wake-on-delivery: false\n', false],
  ])('parses wake permission %s', (field, expected) => {
    const result = parseMonitor(
      `---\nwatch: {type: schedule, cron: "* * * * *"}\n${field}---\n`,
      '/monitors/a/MONITOR.md',
    );
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.monitor.frontmatter.wakeOnDelivery).toBe(expected);
  });
  it.each(['null', 'yes', '"true"', '1'])(
    'rejects non-boolean wake permission %s',
    (value) => {
      expect(
        parseMonitor(
          `---\nwatch: {type: schedule, cron: "* * * * *"}\nwake-on-delivery: ${value}\n---\n`,
          '/monitors/a/MONITOR.md',
        ).ok,
      ).toBe(false);
    },
  );
  // 001 §5.1: YAML timestamps are scalars, even when the YAML loader
  // represents them as Date objects. They must not become empty declarations.
  it.each([
    '2026-11-03',
    '2026-11-03T12:34:56Z',
    '!!timestamp 2026-11-03',
    '"2026-11-03"',
  ])('rejects a scalar shape declaration: %s', (shape) => {
    const filePath = '/monitors/shape/MONITOR.md';
    const result = parseMonitor(
      `---\nwatch: {type: schedule, cron: "* * * * *"}\nshape: ${shape}\n---\n`,
      filePath,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.filePath).toBe(filePath);
    expect(result.error).toContain('shape:');
    expect(result.error).toContain('expected object');
  });

  it.each([
    { declaration: '', expected: undefined },
    { declaration: 'shape: {}\n', expected: {} },
    {
      declaration: 'shape:\n  render: rendered\n',
      expected: { render: 'rendered' },
    },
  ])(
    'preserves valid shape mappings and omission: $declaration',
    ({ declaration, expected }) => {
      const result = parseMonitor(
        `---\nwatch: {type: schedule, cron: "* * * * *"}\n${declaration}---\n`,
        '/monitors/shape/MONITOR.md',
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.monitor.frontmatter.shape).toEqual(expected);
      expect(result.monitor.frontmatter.urgency).toBe('normal');
      expect(result.monitor.frontmatter.baselineStrategy).toBe('net');
    },
  );

  it('parses valid full monitor', () => {
    const result = parseMonitor(
      validContent,
      '/monitors/github-pr-review/MONITOR.md',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.monitor.id).toBe('github-pr-review');
    expect(result.monitor.frontmatter.name).toBe('GitHub PR review monitor');
    expect(result.monitor.frontmatter.watch.type).toBe('api-poll');
    expect(result.monitor.frontmatter.urgency).toBe('normal');
    expect(result.monitor.frontmatter.notify).toEqual({
      strategy: 'debounce',
      'settle-for': '5m',
    });
    expect(result.monitor.frontmatter.tags).toEqual(['github', 'review']);
    expect(result.monitor.instructions).toBe(
      'When new PR reviews are detected, summarize them and add a todo item to address feedback.',
    );
    expect(result.monitor.filePath).toBe(
      '/monitors/github-pr-review/MONITOR.md',
    );
  });

  it('parses minimal valid monitor', () => {
    const result = parseMonitor(
      minimalContent,
      '/monitors/file-watcher/MONITOR.md',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.monitor.id).toBe('file-watcher');
    expect(result.monitor.frontmatter.urgency).toBe('high');
    expect(result.monitor.frontmatter.notify).toBeUndefined();
    expect(result.monitor.frontmatter.tags).toBeUndefined();
  });

  it('derives id from parent folder name', () => {
    const result = parseMonitor(
      minimalContent,
      '/home/user/.claude/monitors/my-custom-monitor/MONITOR.md',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.monitor.id).toBe('my-custom-monitor');
  });

  it('returns body content as instructions (trimmed)', () => {
    const content = yaml`---
name: Test
watch:
  type: file-fingerprint
  globs: ["*.ts"]
urgency: normal
---

  Some instructions with leading whitespace.

  And trailing whitespace.

`;
    const result = parseMonitor(content, '/monitors/test/MONITOR.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.monitor.instructions).toBe(
      'Some instructions with leading whitespace.\n\n  And trailing whitespace.',
    );
  });

  it('returns error for missing frontmatter', () => {
    const content = 'Just some markdown without frontmatter.';
    const result = parseMonitor(content, '/monitors/no-fm/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // `watch` is required; the error surfaces it
    expect(result.error).toContain('watch');
  });

  it('parses a range urgency band from YAML frontmatter (issue #109 / 001 §3.2)', () => {
    // Proves `normal..high` survives gray-matter/YAML as a plain scalar (no
    // quoting needed) and is expanded into the low/high band bounds.
    const content = yaml`---
name: Salience-aware monitor
watch:
  type: file-fingerprint
  globs:
    - "**/*.ts"
urgency: normal..high
---

Handle salient changes.
`;
    const result = parseMonitor(content, '/monitors/banded/MONITOR.md');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.monitor.frontmatter.urgency).toBe('normal');
    expect(result.monitor.frontmatter.urgencyMax).toBe('high');
  });

  it('rejects an inverted range urgency band (issue #109 / 001 §3.2)', () => {
    const content = yaml`---
name: Inverted band
watch:
  type: file-fingerprint
  globs:
    - "**/*.ts"
urgency: high..normal
---

Handle it.
`;
    const result = parseMonitor(content, '/monitors/inverted/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('urgency');
  });

  it('returns error for invalid frontmatter values', () => {
    const content = yaml`---
name: Test
watch:
  type: file-fingerprint
  globs: ["*.ts"]
urgency: critical
---

Instructions.
`;
    const result = parseMonitor(content, '/monitors/bad/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('urgency');
  });

  it('returns error for missing required watch block', () => {
    const content = yaml`---
name: Test
urgency: normal
---

Instructions.
`;
    const result = parseMonitor(content, '/monitors/no-watch/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('watch');
  });

  it('returns error for watch block missing type', () => {
    const content = yaml`---
name: Test
watch:
  globs: ["*.ts"]
urgency: normal
---

Instructions.
`;
    const result = parseMonitor(content, '/monitors/no-type/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('type');
  });

  it('returns error for invalid notify config', () => {
    const content = yaml`---
name: Test
watch:
  type: file-fingerprint
  globs: ["*.ts"]
urgency: normal
notify:
  strategy: debounce
---

Instructions.
`;
    const result = parseMonitor(content, '/monitors/bad-notify/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('settle-for');
  });

  it('preserves filePath in error result', () => {
    const result = parseMonitor('---\n---\n', '/some/path/MONITOR.md');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.filePath).toBe('/some/path/MONITOR.md');
  });

  it('rejects old source/scope shape (hard cut — no back-compat)', () => {
    const content = yaml`---
source: file-fingerprint
urgency: normal
scope:
  globs:
    - '**/*.ts'
---
Instructions.
`;
    const result = parseMonitor(content, '/monitors/old-shape/MONITOR.md');
    expect(result.ok).toBe(false);
  });
});

const FRONTMATTER = yaml`---
watch:
  type: file-fingerprint
  globs:
    - 'src/**/*.ts'
urgency: normal
---
Body instructions.
`;

it('derives the id from the filename for a flat monitor file', () => {
  const outcome = parseMonitor(
    FRONTMATTER,
    '/repo/.claude/monitors/watch-src.md',
  );
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.monitor.id).toBe('watch-src');
});

it('derives the id from the parent directory for a folder monitor (MONITOR.md)', () => {
  const outcome = parseMonitor(
    FRONTMATTER,
    '/repo/.claude/monitors/pr-watch/MONITOR.md',
  );
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.monitor.id).toBe('pr-watch');
});

it('derives the id correctly for an extension-less flat path', () => {
  const outcome = parseMonitor(FRONTMATTER, '/x/.claude/monitors/noext');
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.monitor.id).toBe('noext');
});

it('derives the id correctly for a multi-dot flat filename', () => {
  const outcome = parseMonitor(FRONTMATTER, '/x/.claude/monitors/foo.bar.md');
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.monitor.id).toBe('foo.bar');
});

it('rejects a path whose basename is .md (empty derived id)', () => {
  const outcome = parseMonitor(FRONTMATTER, '/x/.claude/monitors/.md');
  expect(outcome.ok).toBe(false);
  if (!outcome.ok)
    expect(outcome.error).toContain('Could not derive a monitor id');
});

it('rejects a dotfile path like .foo.md (non-empty but dot-prefixed id)', () => {
  const outcome = parseMonitor(FRONTMATTER, '/x/.claude/monitors/.foo.md');
  expect(outcome.ok).toBe(false);
  if (!outcome.ok)
    expect(outcome.error).toContain('Could not derive a monitor id');
});

it('sets displayName to the frontmatter name when present', () => {
  const outcome = parseMonitor(
    validContent,
    '/monitors/github-pr-review/MONITOR.md',
  );
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) return;
  expect(outcome.monitor.displayName).toBe('GitHub PR review monitor');
});

it('sets displayName to the id when name is omitted', () => {
  const outcome = parseMonitor(
    FRONTMATTER,
    '/repo/.claude/monitors/watch-src.md',
  );
  expect(outcome.ok).toBe(true);
  if (!outcome.ok) return;
  expect(outcome.monitor.frontmatter.name).toBeUndefined();
  expect(outcome.monitor.displayName).toBe(outcome.monitor.id);
});

describe('frontmatter language', () => {
  const probe = globalThis as { __monitorFrontmatterRan?: boolean };

  it.each([
    '---js',
    '---javascript',
    '--- js',
    '---JS',
    '\uFEFF---js',
    '---coffee',
    '---json',
    '---\rjs',
  ])('never evaluates a monitor that opens with %j', (fence) => {
    delete probe.__monitorFrontmatterRan;
    const outcome = parseMonitor(
      `${fence}\n(globalThis.__monitorFrontmatterRan = true, { watch: { type: 'schedule' } })\n---\nBody\n`,
      '/repo/.claude/monitors/probe.md',
    );
    expect(probe.__monitorFrontmatterRan).toBeUndefined();
    expect(outcome).toMatchObject({
      ok: false,
      error: expect.stringContaining('must be YAML') as string,
    });
  });

  it.each(['---', '---yaml', '--- yml', '\uFEFF---', '---\r'])(
    'accepts YAML that opens with %j',
    (fence) => {
      const outcome = parseMonitor(
        `${fence}\nwatch:\n  type: schedule\ncadence:\n  interval: 1h\n---\nBody\n`,
        '/repo/.claude/monitors/probe.md',
      );
      expect(outcome.ok).toBe(true);
    },
  );
});
