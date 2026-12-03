/** Discover whether the Docker daemon can run the install smoke. */
import { execFileSync } from 'node:child_process';

/**
 * A failed or timed-out daemon probe means the smoke cannot run.
 * @internal
 */
export function probeDocker(run: typeof execFileSync = execFileSync): boolean {
  try {
    run('docker', ['info'], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}
