/** Catch-up delivery of `incoming-changes`: two observed steps, one claim (003 §6.3). */
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AgentMonitorRuntime,
  RuntimeStore,
  SourceRegistry,
  claudeCodeAdapter,
  createDb,
} from '@agentmonitors/core';
import incoming from '@agentmonitors/source-incoming-changes';
import { buildEventBlock } from '../delivery-event-render.js';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function git(repo: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

describe('incoming-changes catch-up delivery', () => {
  it('labels the summary as the latest step while the diff spans both unseen steps', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'am855-')));
    roots.push(root);
    const repo = path.join(root, 'repo');
    mkdirSync(repo);
    git(repo, ['init', '-b', 'main']);
    const commit = (content: string, message: string) => {
      writeFileSync(path.join(repo, 'a.txt'), content);
      git(repo, ['add', '.']);
      git(repo, ['commit', '-m', message]);
      return git(repo, ['rev-parse', 'HEAD']).slice(0, 7);
    };
    commit('A\n', 'first');

    const monitors = path.join(root, 'monitors');
    mkdirSync(path.join(monitors, 'incoming'), { recursive: true });
    writeFileSync(
      path.join(monitors, 'incoming', 'MONITOR.md'),
      `---\nname: Incoming\nwatch: ${JSON.stringify({ type: 'incoming-changes', paths: ['a.txt'], cwd: repo, interval: '1s' })}\nurgency: normal\n---\nReview changes.\n`,
    );
    const registry = new SourceRegistry();
    registry.register(incoming);
    const runtime = new AgentMonitorRuntime(
      new RuntimeStore(createDb(path.join(root, 'state.db'))),
      registry,
      [claudeCodeAdapter],
    );
    const session = runtime.openSession(
      claudeCodeAdapter.createSessionInput({
        hostSessionId: 'catch-up',
        workspacePath: root,
      }),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    await runtime.tick(monitors, root);
    // The source takes no file snapshot at baseline, so the first event is
    // what gives this session a diff anchor for the file.
    commit('B\n', 'seen step');
    vi.setSystemTime(new Date('2026-01-01T00:00:02Z'));
    await runtime.tick(monitors, root);
    expect(
      runtime.claimDelivery(session.id, 'post-compact')?.events,
    ).toHaveLength(1);
    runtime.acknowledgeSession(session.id);

    const c = commit('C\n', 'first unseen step');
    vi.setSystemTime(new Date('2026-01-01T00:00:04Z'));
    await runtime.tick(monitors, root);
    const d = commit('D\n', 'second unseen step');
    vi.setSystemTime(new Date('2026-01-01T00:00:06Z'));
    await runtime.tick(monitors, root);

    const claim = runtime.claimDelivery(session.id, 'post-compact');
    expect(claim?.events).toHaveLength(1);
    const [event] = claim?.events ?? [];
    if (!event) throw new Error('Expected one delivered event');
    const block = buildEventBlock(event, (value) => value);
    expect(block).toContain(
      `Git ref change: a.txt (modified) in latest step ${c}..${d}: ${d} second unseen step (Test)\n`,
    );
    expect(block).not.toContain('first unseen step');
    // The diff is re-anchored to what the session last saw: it spans B..D.
    expect(block).toContain('- 1: B\n+ 1: D');
  });
});
