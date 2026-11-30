/** Host observations contain only the evidence needed for a per-session diagnosis. */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyCodexAncestry,
  hostModeForRoute,
  observeCodexHost,
  readHostObservation,
  writeHostObservation,
  hostObservationPath,
} from './codex-host-mode.js';

describe('Codex host ancestry', () => {
  it.each([
    [['codex', '--strict-config'], ['--strict-config']],
    [['codex', '-mgpt-6.1-terra', '--no-daemon'], ['--no-daemon']],
    [
      [
        'codex',
        '-anever',
        '-C/tmp',
        '-pdefault',
        '-sworkspace-write',
        '-iimage.png',
        '--no-daemon',
      ],
      ['--no-daemon'],
    ],
    [['codex', '--add-dir', 'app-server', '--no-daemon'], ['--no-daemon']],
    [['codex', 'fork', '--last', '--no-daemon'], ['--no-daemon']],
    [['codex', '--ask-for-approval', 'never', '--no-daemon'], ['--no-daemon']],
    [
      [
        'codex',
        '--ask-for-approval',
        'never',
        '--dangerously-bypass-hook-trust',
      ],
      ['--dangerously-bypass-hook-trust'],
    ],
    [['codex', '--no-alt-screen', '--no-daemon'], ['--no-daemon']],
    [['codex', 'resume', '--last', '--no-daemon'], ['--no-daemon']],
    [
      ['codex', '--no-alt-screen', '--dangerously-bypass-hook-trust'],
      ['--dangerously-bypass-hook-trust'],
    ],
    [['codex', '--', 'app-server'], []],
  ])('interprets TUI command and option positions: %j', (argv, flags) => {
    expect(classifyCodexAncestry([{ executable: '/bin/codex', argv }])).toEqual(
      { kind: 'tui', flags },
    );
  });
  it('walks the Desktop Electron utility parent to the application', async () => {
    const entries = new Map([
      [11, { parent: 12, executable: '/bin/sh', argv: ['sh'] }],
      [
        12,
        {
          parent: 13,
          executable: '/bin/codex',
          argv: [
            'codex',
            '-c',
            'features.code_mode_host=true',
            'app-server',
            '--analytics-default-enabled',
          ],
        },
      ],
      [
        13,
        {
          parent: 14,
          executable:
            '/Applications/ChatGPT.app/Contents/Frameworks/ChatGPT Helper.app/Contents/MacOS/ChatGPT Helper',
          argv: [],
        },
      ],
      [
        14,
        {
          parent: 1,
          executable: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
          argv: [],
        },
      ],
    ]);
    expect(await observeCodexHost(11, async (pid) => entries.get(pid))).toEqual(
      { kind: 'desktop', flags: [] },
    );
  });
  it('recognizes a managed daemon without retaining arguments or paths', () => {
    expect(
      classifyCodexAncestry([
        {
          executable: '/private/bin/codex',
          argv: [
            'codex',
            'app-server',
            '--managed-daemon',
            '--listen',
            'secret',
          ],
        },
      ]),
    ).toEqual({ kind: 'daemon', flags: [] });
  });
  it('records only recognized override flag names for a TUI', () => {
    expect(
      classifyCodexAncestry([
        {
          executable: '/private/bin/codex',
          argv: ['codex', '-c', 'secret=abc', '--no-daemon'],
        },
      ]),
    ).toEqual({ kind: 'tui', flags: ['-c', '--no-daemon'] });
  });
  it('does not infer an embedded session from an arbitrary process', () => {
    expect(
      classifyCodexAncestry([
        { executable: '/bin/node', argv: ['node', '-c'] },
      ]),
    ).toEqual({ kind: 'unknown', flags: [] });
  });
  it('recognizes a Desktop ancestor of its own app-server', () => {
    expect(
      classifyCodexAncestry([
        { executable: '/private/codex', argv: ['codex', 'app-server'] },
        {
          executable: '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
          argv: ['ChatGPT'],
        },
      ]),
    ).toEqual({ kind: 'desktop', flags: [] });
  });
  it('does not identify an unrecognized app-server as a shared daemon', () => {
    expect(
      classifyCodexAncestry([
        { executable: '/private/codex', argv: ['codex', 'app-server'] },
      ]),
    ).toEqual({ kind: 'unknown', flags: [] });
  });
  it('does not treat an override value as a second flag', () => {
    expect(
      classifyCodexAncestry([
        { executable: '/bin/codex', argv: ['codex', '-c', '--no-daemon'] },
      ]),
    ).toEqual({ kind: 'tui', flags: ['-c'] });
  });
  it('does not scan an unrecognized option value as a flag', () => {
    expect(
      classifyCodexAncestry([
        {
          executable: '/bin/codex',
          argv: ['codex', '--unknown', '--no-daemon'],
        },
      ]),
    ).toEqual({ kind: 'tui', flags: [] });
  });
  it('suppresses an embedded claim unless the route established a missing thread', () => {
    const observation = { kind: 'tui', flags: ['--no-daemon'] } as const;
    expect(
      hostModeForRoute(observation, 'Control connection failed.').mode,
    ).toBe('unknown');
    expect(
      hostModeForRoute(observation, 'Control connection failed.'),
    ).toMatchObject({
      mode: 'unknown',
      cause: expect.stringContaining('--no-daemon'),
      fix: expect.stringContaining('codex --remote'),
    });
    expect(
      hostModeForRoute(
        observation,
        'thread not loaded: the hook session ID was not listed on the shared control socket.',
      ),
    ).toMatchObject({ mode: 'embedded' });
  });
  it('warns about bypassing hook trust even when attachment is unknown', () => {
    const mode = hostModeForRoute(
      { kind: 'tui', flags: ['--dangerously-bypass-hook-trust'] },
      'Control connection failed.',
    );
    expect(mode.mode).toBe('unknown');
    expect(mode.cause).toMatch(/bypass.*trust/i);
    expect(mode.fix).toMatch(/remove.*bypass/i);
  });
  it('uses the injected bounded parent reader and stops at an unrelated process', async () => {
    const visited: number[] = [];
    const result = await observeCodexHost(11, async (pid) => {
      visited.push(pid);
      if (pid === 11)
        return { parent: 12, executable: '/bin/sh', argv: ['sh'] };
      if (pid === 12)
        return {
          parent: 13,
          executable: '/bin/codex',
          argv: ['codex', '--no-daemon'],
        };
      return { parent: 1, executable: '/private/ChatGPT', argv: ['ChatGPT'] };
    });
    expect(result).toEqual({ kind: 'tui', flags: ['--no-daemon'] });
    expect(visited).toEqual([11, 12]);
  });
  it('returns unknown when ancestry is unavailable', async () => {
    await expect(observeCodexHost(11, async () => undefined)).resolves.toEqual({
      kind: 'unknown',
      flags: [],
    });
  });
  it('stores only a sanitized observation and rejects an older start', () => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'host-mode-'));
    try {
      writeHostObservation(workspace, 's', 200, { kind: 'tui', flags: ['-c'] });
      writeHostObservation(workspace, 's', 100, { kind: 'daemon', flags: [] });
      expect(readHostObservation(workspace, 's')).toEqual({
        startedAt: 200,
        kind: 'tui',
        flags: ['-c'],
      });
      expect(
        JSON.parse(readFileSync(hostObservationPath(workspace, 's'), 'utf8')),
      ).toEqual({ kind: 'tui', flags: ['-c'] });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
