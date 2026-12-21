import { Command } from 'commander';
import { getCliVersion } from './cli-version.js';
import { initCommand } from './commands/init.js';
import { validateCommand } from './commands/validate.js';
import { scanCommand } from './commands/scan.js';
import { monitorTestCommand } from './commands/monitor-test.js';
import { sourceCommand } from './commands/source.js';
import { schemaCommand } from './commands/schema.js';
import { daemonCommand } from './commands/daemon.js';
import { doctorCommand } from './commands/doctor.js';
import { verifyCommand } from './commands/verify.js';
import { sessionCommand } from './commands/session.js';
import { postCommand } from './commands/post.js';
import { eventsCommand } from './commands/events.js';
import { hookCommand } from './commands/hook.js';
import { channelCommand } from './commands/channel.js';
import { watchCommand } from './commands/watch.js';
import { CODEX_HOOK_DEADLINE_MS } from './codex-hook-deadline.js';
import { CODEX_START_BACKGROUND_ENV } from './hook-recovery.js';
import { enforceHookExitZero, HOST_HOOK_COMMANDS } from './hook-exit.js';

const program = new Command();

program
  .name('agentmonitors')
  .description('Durable observation and event delivery for AI agents')
  .version(getCliVersion());

program.addCommand(initCommand);
program.addCommand(validateCommand);
program.addCommand(scanCommand);
program.addCommand(monitorTestCommand);
program.addCommand(sourceCommand);
program.addCommand(schemaCommand);
program.addCommand(daemonCommand);
program.addCommand(doctorCommand);
program.addCommand(verifyCommand);
program.addCommand(sessionCommand);
program.addCommand(eventsCommand);
program.addCommand(postCommand);
program.addCommand(hookCommand);
program.addCommand(channelCommand);
program.addCommand(watchCommand);

// Foreground Codex hooks own their process: diagnostics must not keep it alive.
// Detached registration has its own lifecycle and must not use this watchdog.
let codexHookWatchdog: NodeJS.Timeout | undefined;
program.hook('preAction', (_command, action) => {
  // A host hook never exits non-zero, whatever happens inside it.
  if (HOST_HOOK_COMMANDS.has(`${action.parent?.name() ?? ''} ${action.name()}`))
    enforceHookExitZero();
  if (
    action.parent?.name() === 'hook' &&
    ['deliver', 'session-start', 'session-end'].includes(action.name()) &&
    action.opts()['host'] === 'codex' &&
    process.env['AGENTMONITORS_CODEX_REGISTER_BACKGROUND'] !== '1' &&
    process.env[CODEX_START_BACKGROUND_ENV] !== '1'
  ) {
    codexHookWatchdog = setTimeout(
      () => process.exit(0),
      CODEX_HOOK_DEADLINE_MS,
    );
    codexHookWatchdog.unref();
  }
});
program.hook('postAction', () => {
  // Actions await the advisory write callback and commit, or their deadline,
  // before returning. Pending best-effort diagnostics may be discarded.
  if (codexHookWatchdog) process.exit(0);
});

// `parseAsync` (not `parse`): several command actions are `async`, and Commander
// does not await an action passed to the synchronous `parse()` — an action that
// rejects (e.g. `daemon run`'s loop) would surface as an unhandled promise
// rejection with a noisy stack instead of a clean error + non-zero exit. CJS
// bundles have no top-level `await`, so we handle the returned promise here.
program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Error: ${message}`);
  process.exitCode = 1;
});
