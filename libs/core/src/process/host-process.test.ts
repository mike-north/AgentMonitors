import { describe, expect, it } from 'vitest';
import {
  detectHostProcess,
  hostProcessLiveness,
  parseProcStatAncestry,
  parsePsAncestryOutput,
  readHostAncestryEntry,
  type HostAncestryEntry,
  type HostAncestryReader,
} from './host-process.js';
import { readProcessTable } from './process-table.js';
import {
  claudeCodeCliSignature,
  claudeCodeSurface,
  detectClaudeCodeHostProcess,
  VERIFIED_HOST_SURFACES_ENV,
} from '../adapter/claude-host-process.js';

type Row = [pid: number, ppid: number, command: string, startTime?: string];

/** A fabricated process table: each pid reads as its row, others are absent. */
function table(rows: readonly Row[]): HostAncestryReader {
  const byPid = new Map<number, HostAncestryEntry>(
    rows.map(([pid, ppid, command, startTime]) => [
      pid,
      { pid, ppid, command, startTime: startTime ?? `start-${String(pid)}` },
    ]),
  );
  return (pid) => {
    const entry = byPid.get(pid);
    return Promise.resolve(
      entry === undefined ? { status: 'absent' } : { status: 'found', entry },
    );
  };
}

/** A reader that answers from successive tables, one per read of a pid. */
function changingTable(
  first: readonly Row[],
  later: readonly Row[],
): HostAncestryReader {
  const seen = new Set<number>();
  const before = table(first);
  const after = table(later);
  return (pid) => {
    if (seen.has(pid)) return after(pid);
    seen.add(pid);
    return before(pid);
  };
}

const detect = (read: HostAncestryReader) =>
  detectHostProcess({ selfPid: 100, signature: claudeCodeCliSignature, read });

describe('host-process ancestry walk (002 §6.3)', () => {
  it('finds the Claude process above the hook through wrapper shells', async () => {
    const result = await detect(
      table([
        [100, 90, 'node'],
        [90, 80, 'sh'],
        [80, 70, 'bash'],
        [70, 60, 'claude'],
        [60, 1, 'login'],
      ]),
    );
    expect(result).toEqual({
      kind: 'identified',
      pid: 70,
      startTime: 'start-70',
    });
  });

  it('matches a host command given as a path', async () => {
    const result = await detect(
      table([
        [100, 70, 'node'],
        [70, 60, '/Users/me/.local/bin/claude'],
        [60, 1, 'zsh'],
      ]),
    );
    expect(result).toMatchObject({ kind: 'identified', pid: 70 });
  });

  it('abstains when two Claude processes are in the ancestry', async () => {
    // A Claude session that launched another Claude through its shell tool:
    // which one owns the session is not certain.
    const result = await detect(
      table([
        [100, 90, 'sh'],
        [90, 70, 'claude'],
        [70, 65, 'bash'],
        [65, 60, 'claude'],
        [60, 1, 'zsh'],
      ]),
    );
    expect(result.kind).toBe('unknown');
    expect(result).toMatchObject({
      reason: expect.stringContaining('more than one') as unknown,
    });
  });

  it('abstains when only wrapper shells lead to init', async () => {
    const result = await detect(
      table([
        [100, 90, 'node'],
        [90, 80, 'sh'],
        [80, 1, 'bash'],
      ]),
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('reached pid 1') as unknown,
    });
  });

  it('abstains when an unrecognised process sits between the hook and Claude', async () => {
    const result = await detect(
      table([
        [100, 90, 'sh'],
        [90, 70, 'tmux'],
        [70, 1, 'claude'],
      ]),
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('unrecognised process (tmux') as unknown,
    });
  });

  it('abstains when a parent is missing', async () => {
    const result = await detect(
      table([
        [100, 90, 'node'],
        [90, 80, 'sh'],
      ]),
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('parent pid 80') as unknown,
    });
  });

  it('abstains when the hook process itself cannot be read', async () => {
    expect((await detect(table([]))).kind).toBe('unknown');
  });

  it('abstains when a read fails', async () => {
    const result = await detectHostProcess({
      selfPid: 100,
      signature: claudeCodeCliSignature,
      read: (pid) =>
        Promise.resolve(
          pid === 100
            ? {
                status: 'found',
                entry: { pid, ppid: 90, startTime: '1', command: 'node' },
              }
            : { status: 'unreadable', reason: 'permission denied' },
        ),
    });
    expect(result).toEqual({ kind: 'unknown', reason: 'permission denied' });
  });

  it('abstains when the depth cap is reached', async () => {
    const rows: Row[] = [[100, 99, 'node']];
    for (let pid = 99; pid > 2; pid--) rows.push([pid, pid - 1, 'sh']);
    const result = await detectHostProcess({
      selfPid: 100,
      signature: claudeCodeCliSignature,
      read: table(rows),
      maxDepth: 4,
    });
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('within 4 ancestors') as unknown,
    });
  });

  it('abstains when the candidate pid is reused during the walk', async () => {
    // The second read of pid 70 shows a different start identity: the Claude
    // process exited and its pid now belongs to another process.
    const rows: Row[] = [
      [100, 90, 'node'],
      [90, 70, 'sh'],
      [70, 1, 'claude', 'boot+500'],
    ];
    const result = await detect(
      changingTable(rows, [
        [100, 90, 'node'],
        [90, 1, 'sh'],
        [70, 1, 'claude', 'boot+900'],
      ]),
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('changed identity') as unknown,
    });
  });

  it('abstains when the process below the candidate is reparented during the walk', async () => {
    const result = await detect(
      changingTable(
        [
          [100, 90, 'node'],
          [90, 70, 'sh'],
          [70, 1, 'claude'],
        ],
        [
          [100, 90, 'node'],
          [90, 1, 'sh'],
          [70, 1, 'claude'],
        ],
      ),
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('no longer descends') as unknown,
    });
  });

  it('never throws, even when the reader does', async () => {
    const result = await detectHostProcess({
      selfPid: 100,
      signature: claudeCodeCliSignature,
      read: () => Promise.reject(new Error('boom')),
    });
    expect(result).toMatchObject({ kind: 'unknown' });
  });
});

describe('recorded host-process liveness', () => {
  const recorded = { pid: 70, startTime: 'boot+500' };

  it('is alive while the same process holds the pid', () => {
    expect(
      hostProcessLiveness(recorded, {
        supported: true,
        processes: [{ pid: 70, pgid: 70, startTime: 'boot+500' }],
      }),
    ).toBe('alive');
  });

  it('counts a reused pid with a different start identity as gone', () => {
    expect(
      hostProcessLiveness(recorded, {
        supported: true,
        processes: [{ pid: 70, pgid: 70, startTime: 'boot+900' }],
      }),
    ).toBe('gone');
  });

  it('is gone when no process holds the pid, and unknown without evidence', () => {
    expect(
      hostProcessLiveness(recorded, { supported: true, processes: [] }),
    ).toBe('gone');
    expect(
      hostProcessLiveness(recorded, { supported: false, reason: 'no ps' }),
    ).toBe('unknown');
  });
});

describe('platform ancestry parsing', () => {
  it('parses a /proc stat line whose comm holds spaces and parentheses', () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
    fields[4 - 3] = '4242';
    fields[22 - 3] = '987654';
    expect(
      parseProcStatAncestry(`123 (we (ird) name) ${fields.join(' ')}`),
    ).toEqual({
      pid: 123,
      ppid: 4242,
      startTime: '987654',
      command: 'we (ird) name',
    });
    expect(parseProcStatAncestry('garbage')).toBeUndefined();
  });

  it('parses ps output and keeps the lstart text exactly', () => {
    expect(
      parsePsAncestryOutput(
        '  701   650 Wed Nov  1 10:00:00 2026     /usr/local/bin/claude\n',
      ),
    ).toEqual({
      pid: 701,
      ppid: 650,
      startTime: 'Wed Nov  1 10:00:00 2026',
      command: '/usr/local/bin/claude',
    });
    expect(parsePsAncestryOutput('')).toBeUndefined();
  });

  it.runIf(process.platform === 'linux' || process.platform === 'darwin')(
    'reads this process with the same start identity as the process table',
    async () => {
      const lookup = await readHostAncestryEntry(process.pid);
      expect(lookup.status).toBe('found');
      if (lookup.status !== 'found') return;
      expect(lookup.entry.ppid).toBe(process.ppid);
      const reading = await readProcessTable();
      expect(
        hostProcessLiveness(
          { pid: process.pid, startTime: lookup.entry.startTime },
          reading,
        ),
      ).toBe('alive');
    },
  );
});

describe('Claude Code host-process gate', () => {
  const read = table([
    [100, 90, 'sh'],
    [90, 1, 'claude'],
  ]);

  it('classifies the CLI surface from CLAUDE_CODE_ENTRYPOINT', () => {
    expect(claudeCodeSurface({ CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(
      'claude-code-cli',
    );
    expect(claudeCodeSurface({ CLAUDE_CODE_ENTRYPOINT: 'claude-vscode' })).toBe(
      'claude-code:claude-vscode',
    );
    expect(claudeCodeSurface({})).toBe('claude-code:unknown-entrypoint');
  });

  it('records unknown for the CLI until it is verified', async () => {
    const result = await detectClaudeCodeHostProcess({
      env: { CLAUDE_CODE_ENTRYPOINT: 'cli' },
      selfPid: 100,
      read,
    });
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('not yet verified') as unknown,
    });
  });

  it('never detects for other surfaces, even when listed as verified', async () => {
    const result = await detectClaudeCodeHostProcess({
      env: {
        CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
        [VERIFIED_HOST_SURFACES_ENV]: 'claude-code:claude-desktop',
      },
      selfPid: 100,
      read,
    });
    expect(result.kind).toBe('unknown');
  });

  it('detects for the CLI when the internal switch verifies it', async () => {
    const result = await detectClaudeCodeHostProcess({
      env: {
        CLAUDE_CODE_ENTRYPOINT: 'cli',
        [VERIFIED_HOST_SURFACES_ENV]: 'claude-code-cli',
      },
      selfPid: 100,
      read,
    });
    expect(result).toEqual({
      kind: 'identified',
      pid: 90,
      startTime: 'start-90',
      surface: 'claude-code-cli',
    });
  });
});

describe('host-process walk: node launchers and the time budget (002 §6.3)', () => {
  const args =
    (byPid: Record<number, string>) =>
    (pid: number): Promise<string | undefined> =>
      Promise.resolve(byPid[pid]);
  const run = (
    rows: readonly Row[],
    byPid: Record<number, string>,
    extra: { budgetMs?: number } = {},
  ) =>
    detectHostProcess({
      selfPid: 100,
      signature: claudeCodeCliSignature,
      read: table(rows),
      readArguments: args(byPid),
      ...extra,
    });

  it('treats a node process running the Claude Code entrypoint as a Claude candidate', async () => {
    const result = await run(
      [
        [100, 90, 'sh'],
        [90, 70, 'node'],
        [70, 60, 'zsh'],
        [60, 1, 'login'],
      ],
      { 90: 'node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js' },
    );
    expect(result).toEqual({
      kind: 'identified',
      pid: 90,
      startTime: 'start-90',
    });
  });

  it('abstains when an npm-installed claude runs inside a native claude', async () => {
    // The inner claude shows comm "node"; without its argv it would be walked
    // through as a wrapper and the outer claude recorded: a wrong process.
    const result = await run(
      [
        [100, 90, 'sh'],
        [90, 80, 'node'],
        [80, 70, 'bash'],
        [70, 60, 'claude'],
        [60, 1, 'zsh'],
      ],
      { 90: 'node /opt/homebrew/bin/claude --resume' },
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('more than one') as unknown,
    });
  });

  it('abstains when a second claude sits above an unrecognised process', async () => {
    const result = await run(
      [
        [100, 90, 'sh'],
        [90, 70, 'claude'],
        [70, 65, 'tmux'],
        [65, 60, 'claude'],
        [60, 1, 'zsh'],
      ],
      {},
    );
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('more than one') as unknown,
    });
  });

  it('still walks through a node wrapper whose argv is not Claude', async () => {
    const result = await run(
      [
        [100, 90, 'node'],
        [90, 70, 'npx'],
        [70, 60, 'claude'],
        [60, 1, 'zsh'],
      ],
      { 90: 'npx agentmonitors session start' },
    );
    expect(result).toMatchObject({ kind: 'identified', pid: 70 });
  });

  it('abstains to unknown when the walk exceeds its time budget', async () => {
    const hang: HostAncestryReader = () => new Promise(() => undefined);
    const started = Date.now();
    const result = await detectHostProcess({
      selfPid: 100,
      signature: claudeCodeCliSignature,
      read: hang,
      budgetMs: 50,
    });
    expect(result).toMatchObject({
      kind: 'unknown',
      reason: expect.stringContaining('did not finish within 50 ms') as unknown,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe('host-process readHostArguments', () => {
  it('reads this process command line on Linux', async () => {
    if (process.platform !== 'linux') return;
    const { readHostArguments } = await import('./host-process.js');
    const text = await readHostArguments(process.pid);
    expect(text).toContain(process.argv[1] ?? '');
  });
});
