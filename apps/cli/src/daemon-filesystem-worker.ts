/** Private subprocess entry point for the daemon's filesystem boundary. */
import { statSync } from 'node:fs';
import {
  parseMonitorFile,
  scanMonitorsWithProgress,
} from '@agentmonitors/core';
import fileFingerprint from '@agentmonitors/source-file-fingerprint';
import { resolveChannelBindingAliases } from './transport-heartbeat.js';
import {
  filesystemRequest,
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

if (process.send) {
  process.on('disconnect', () => process.exit());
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
          const value = await fileFingerprint.observe(request.config, {
            previousState,
            now,
            ...(workspacePath === undefined ? {} : { workspacePath }),
          });
          await send({ ok: true, value });
        } else if (request.kind === 'scan') {
          let nextProgressAt = 0;
          const { duplicateIds } = await scanMonitorsWithProgress(
            request.path,
            {
              onProgress() {
                const now = performance.now();
                if (now < nextProgressAt) return;
                nextProgressAt = now + 100;
                void send({ progress: true }).catch(() => process.exit(1));
              },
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
        await send({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }).catch(() => process.exit(1));
      }
    })();
  });
}
