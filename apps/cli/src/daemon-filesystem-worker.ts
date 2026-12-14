/** Private subprocess entry point for the daemon's filesystem boundary. */
import { statSync } from 'node:fs';
import { parseMonitorFile, scanMonitors } from '@agentmonitors/core';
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

if (process.send) {
  process.on('disconnect', () => process.exit());
  process.on('message', (message: unknown) => {
    void (async () => {
      try {
        const request = filesystemRequest.parse(message);
        if (request.kind === 'channel-bindings') {
          const { matches, abandon } = await resolveChannelBindingAliases(
            request.records,
            request.binding,
          );
          process.send?.({ ok: true, value: matches, abandon });
          return;
        }
        const value =
          request.kind === 'scan'
            ? await scanMonitors(request.path)
            : request.kind === 'parse'
              ? parseMonitorFile(request.path)
              : stat(request.path);
        process.send?.({ ok: true, value });
      } catch (error) {
        process.send?.({
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  });
}
