/**
 * A change made as soon as `session start` returns is delivered (002 §2.10).
 * The built command lazy-boots a real detached daemon from the hook's stdin
 * payload, so no fake timer can stand in for the race; observation times are
 * kept short instead. Every daemon started here is stopped by its own pid.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { readLocalState, writeLocalState } from '../local-state.js';

/** The published command bundle, built by Nx before this serial suite runs. */
const cli = path.resolve(import.meta.dirname, '../../dist/index.cjs');

const started: { workspace: string; pid?: number }[] = [];

function run(workspace: string, args: string[], input?: string) {
  const env = { ...process.env };
  delete env['AGENTMONITORS_DB'];
  delete env['AGENTMONITORS_SOCKET'];
  delete env['CLAUDE_PROJECT_DIR'];
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: workspace,
    env,
    input,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return result;
}

/** An enabled project holding one monitor over `notes.md`. */
function project(watch: string, urgency = 'high'): string {
  const home = process.env['HOME'];
  if (!home) throw new Error('The test boundary must supply an isolated HOME.');
  const workspace = path.join(home, 'project');
  const monitor = path.join(workspace, '.claude/monitors/notes');
  mkdirSync(monitor, { recursive: true });
  writeFileSync(path.join(workspace, 'notes.md'), 'baseline\n');
  writeFileSync(
    path.join(monitor, 'MONITOR.md'),
    `---\nname: Notes\nwatch:\n${watch}\nurgency: ${urgency}\n---\nReview.\n`,
  );
  writeLocalState(workspace, { enabled: true });
  started.push({ workspace });
  return workspace;
}

function hook(workspace: string, command: string[], event: string) {
  return run(
    workspace,
    command,
    JSON.stringify({
      session_id: 'baseline-session',
      cwd: workspace,
      hook_event_name: event,
    }),
  );
}

/**
 * Run the SessionStart hook, then `edit` with nothing in between, and only
 * then ask the booted daemon for the pid that cleanup will confirm is gone.
 */
function sessionStart(workspace: string, edit?: () => void) {
  const result = hook(workspace, ['session', 'start'], 'SessionStart');
  edit?.();
  const owned = started.find((entry) => entry.workspace === workspace);
  const socket = readLocalState(workspace).socket;
  if (owned && socket) {
    const status = run(workspace, [
      'daemon',
      'status',
      '--socket',
      socket,
      '--format',
      'json',
    ]);
    owned.pid = (JSON.parse(status.stdout) as { pid?: number }).pid;
  }
  return result;
}

const append = (workspace: string) => () => {
  appendFileSync(path.join(workspace, 'notes.md'), 'change\n');
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return true;
}

afterEach(async () => {
  for (const { workspace, pid } of started.splice(0)) {
    const socket = readLocalState(workspace).socket;
    if (socket) run(workspace, ['daemon', 'stop', '--socket', socket]);
    if (pid === undefined) continue;
    if (!(await until(() => !alive(pid), 10_000))) process.kill(pid, 'SIGKILL');
  }
});

/** Poll the delivery hook until it surfaces the pending change. */
async function delivered(workspace: string) {
  let output = '';
  const found = await until(() => {
    output = hook(workspace, ['hook', 'deliver'], 'UserPromptSubmit').stdout;
    return output.includes('AgentMon');
  }, 70_000);
  expect(found, output).toBe(true);
  return output;
}

it('delivers a file change made as soon as session start returns', async () => {
  const workspace = project(
    "  type: file-fingerprint\n  globs: ['notes.md']\n  interval: 30s",
  );
  const result = sessionStart(workspace, append(workspace));
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('registered');
  expect(result.stderr).not.toContain('baseline');

  expect(await delivered(workspace)).toContain('notes.md');
}, 120_000);

it('waits for a slow first observation before returning', async () => {
  // The source reads the file only after two seconds, so an edit made before
  // the baseline is recorded would always become part of it.
  const workspace = project(
    "  type: command-poll\n  command: ['sh', '-c', 'sleep 2; cat notes.md']\n  interval: 2s",
    'normal',
  );
  const result = sessionStart(workspace, append(workspace));
  expect(result.status).toBe(0);
  expect(result.stderr).not.toContain('baseline');

  await delivered(workspace);
}, 90_000);

it('says baselines are still being taken when the bound is hit', () => {
  const workspace = project(
    "  type: command-poll\n  command: ['sleep', '20']\n  interval: 30s",
  );
  const startedAt = Date.now();
  const result = sessionStart(workspace);

  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain(
    'still taking baselines after 5s for: notes.',
  );
  expect(Date.now() - startedAt).toBeLessThan(20_000);
}, 60_000);

it('reports a failed first observation without waiting out the bound', () => {
  // Nothing listens on port 1, so the request is refused at once.
  const workspace = project(
    "  type: api-poll\n  url: 'http://127.0.0.1:1/'\n  interval: 30s",
  );
  const result = sessionStart(workspace);

  expect(result.status).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toContain('no baseline for: notes');
  expect(result.stderr).toContain('Do not edit watched files yet');

  // With the daemon already up, only the wait itself could use up the bound.
  const startedAt = Date.now();
  const again = sessionStart(workspace);
  expect(again.stderr).toContain('no baseline for: notes');
  expect(Date.now() - startedAt).toBeLessThan(5_000);
}, 60_000);
