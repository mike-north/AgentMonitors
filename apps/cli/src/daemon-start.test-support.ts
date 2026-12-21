/**
 * A stand-in for start-or-join in command tests that mock the daemon IPC
 * module: it spawns through the mocked `spawnDetachedDaemon` and reports ready
 * when the mocked `waitForDaemonAvailable` does. The real start-or-join rules
 * are covered by `daemon-start.test.ts` and the real-process recovery suite.
 */
import { waitForDaemonAvailable } from './daemon-ipc.js';
import type {
  DaemonStartResult,
  DaemonStartTarget,
  StartOrJoinOptions,
} from './daemon-start.js';
import { spawnDetachedDaemon } from './detached-spawn.js';

export async function fakeStartOrJoin(
  target: DaemonStartTarget,
  options: StartOrJoinOptions = {},
): Promise<DaemonStartResult> {
  if (options.detach) {
    options.detach('fake-launch');
    return { status: 'pending', message: 'starting' };
  }
  spawnDetachedDaemon({ ...target, pollMs: 1_000 });
  return (await waitForDaemonAvailable(target.socket, 8_000))
    ? { status: 'ready', started: true }
    : { status: 'uncertain', message: 'the daemon did not answer' };
}
