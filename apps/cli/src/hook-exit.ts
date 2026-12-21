/**
 * Host hooks never fail the host (006 §5): whatever a hook command does, its
 * process exits zero. This is enforced once, here, for every hook entry point,
 * rather than in each command's error paths.
 */

/** Commands a host runs as hooks, as `<parent> <command>`. @internal */
export const HOST_HOOK_COMMANDS: ReadonlySet<string> = new Set([
  'session start',
  'session end',
  'hook deliver',
  'hook session-start',
  'hook session-end',
  'hook pre-compact',
  'hook post-compact',
]);

let enforced = false;

/**
 * Make the current process exit zero, including after an uncaught exception,
 * an unhandled rejection, `process.exitCode = 1` or `process.exit(1)`. The
 * failure is still reported on stderr, which hosts do not read as context.
 * @internal
 */
export function enforceHookExitZero(): void {
  if (enforced) return;
  enforced = true;
  const report = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    try {
      process.stderr.write(`AgentMon hook error: ${message}\n`);
    } catch {
      // stderr may already be closed.
    }
    process.exit(0);
  };
  process.on('uncaughtException', report);
  process.on('unhandledRejection', report);
  process.on('exit', () => {
    process.exitCode = 0;
  });
}
