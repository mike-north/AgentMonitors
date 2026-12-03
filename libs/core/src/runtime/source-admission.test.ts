import { expect, it, vi } from 'vitest';
import { parseMonitor } from '../parser/parse-monitor.js';
import { SourceAdmission } from './source-admission.js';

it('a stale poll completion cannot clear its successor or wake its watcher', async () => {
  const scope = { workspacePath: '/workspace', monitorId: 'held' };
  const parsed = parseMonitor(
    '---\nwatch:\n  type: test-source\n---\nHandling',
    '/workspace/held.md',
  );
  if (!parsed.ok) throw new Error(parsed.error);
  const admission = new SourceAdmission();
  const evaluation = admission.acquireEvaluation(scope);
  admission.open(scope, parsed.monitor);

  const old = admission.acquirePoll(scope);
  if (!old) throw new Error('Expected to acquire the first poll.');
  admission.release(scope, old);
  const successor = admission.acquirePoll(scope);
  if (!successor) throw new Error('Expected to acquire the successor poll.');

  const watch = admission.acquireWatch(scope);
  if (!watch) throw new Error('Expected to acquire the watcher.');
  const controller = new AbortController();
  const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
  const accept = vi.fn((definition) => definition);
  const pending = admission.resumeWatch(
    scope,
    watch,
    controller.signal,
    accept,
  );
  try {
    admission.release(scope, old);
    expect(admission.pollPolicy(scope, successor)).toBe(parsed.monitor);
    expect(removeListener).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();

    admission.release(scope, successor);
    expect(await pending).toBe(parsed.monitor);
    expect(accept).toHaveBeenCalledOnce();
  } finally {
    controller.abort();
    await pending;
    admission.release(scope, watch);
    admission.release(scope, evaluation);
  }
});
