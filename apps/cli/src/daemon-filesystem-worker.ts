/** Private subprocess entry point for the daemon's filesystem boundary. */
import { statSync } from 'node:fs';
import {
  parseMonitorFile,
  scanMonitorsWithProgress,
} from '@agentmonitors/core';
import { observeFileFingerprint } from '@agentmonitors/source-file-fingerprint';
import { resolveChannelBindingAliases } from './transport-heartbeat.js';
import {
  filesystemRequest,
  HELPER_ANNOUNCE_START_FLAG,
  type FilesystemResults,
} from './daemon-filesystem-protocol.js';

function stat(filePath: string): FilesystemResults['stat'] {
  try {
    return statSync(filePath).isDirectory() ? 'directory' : 'other';
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(
      (error as NodeJS.ErrnoException).code ?? '',
    )
      ? 'absent'
      : 'other';
  }
}

function send(message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) {
      reject(new Error('Filesystem lookup IPC disconnected'));
      return;
    }
    process.send(message, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

/**
 * A lost channel means the daemon retired this helper or died without cleanup.
 * process.exit() waits for libuv threadpool work, so a thread blocked in open()
 * on a FIFO or hung mount would keep an orphan alive. SIGKILL does not wait.
 */
function stop(): void {
  process.kill(process.pid, 'SIGKILL');
}

/** Liveness reports for the parent's inactivity deadline, at most every 100 ms. */
function progress(): () => void {
  let nextProgressAt = 0;
  return () => {
    const now = performance.now();
    if (now < nextProgressAt) return;
    nextProgressAt = now + 100;
    void send({ progress: true }).catch(stop);
  };
}

if (process.send) {
  process.on('disconnect', stop);
  process.on('message', (message: unknown) => {
    void (async () => {
      try {
        const request = filesystemRequest.parse(message);
        if (request.kind === 'channel-bindings') {
          const { abandon, ...value } = await resolveChannelBindingAliases(
            request.records,
            request.binding,
          );
          await send({ ok: true, value, abandon });
        } else if (request.kind === 'observe') {
          const { previousState, now, workspacePath } = request.context;
          const value = await observeFileFingerprint(
            request.config,
            {
              previousState,
              now,
              ...(workspacePath === undefined ? {} : { workspacePath }),
            },
            progress(),
          );
          await send({ ok: true, value });
        } else if (request.kind === 'scan') {
          const { duplicateIds } = await scanMonitorsWithProgress(
            request.path,
            {
              onProgress: progress(),
              onOutcome: (outcome) => send({ progress: true, outcome }),
            },
          );
          await send({ ok: true, value: duplicateIds });
        } else {
          const value =
            request.kind === 'parse'
              ? parseMonitorFile(request.path)
              : stat(request.path);
          await send({ ok: true, value });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        await send({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(typeof code === 'string' ? { code } : {}),
          ...(error instanceof Error && error.stack !== undefined
            ? { stack: error.stack }
            : {}),
        }).catch(stop);
      }
    })();
  });
  // The parent's inactivity deadline starts here, after Node and the imports.
  if (process.argv.includes(HELPER_ANNOUNCE_START_FLAG))
    void send({ started: true }).catch(stop);
}
