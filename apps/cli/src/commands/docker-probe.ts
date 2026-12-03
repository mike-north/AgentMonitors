/** Discover whether the Docker daemon can run the install smoke. */
import { execFileSync } from 'node:child_process';

/**
 * Distinguish an unavailable daemon from a probe that exceeded its deadline.
 * @internal
 */
export function probeDocker(
  run: typeof execFileSync = execFileSync,
  timeout = 5_000,
): 'available' | 'failed' | 'timed-out' {
  try {
    run('docker', ['info'], {
      stdio: 'ignore',
      timeout,
      killSignal: 'SIGKILL',
    });
    return 'available';
  } catch (error) {
    return error instanceof Error &&
      'code' in error &&
      error.code === 'ETIMEDOUT'
      ? 'timed-out'
      : 'failed';
  }
}
