/** The daemon runtime must serve Codex sessions through its real delivery path. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRuntime } from './runtime.js';

it('registers Codex and reserves unread work without stranding a failed reservation', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'codex-runtime-'));
  try {
    const runtime = createRuntime(':memory:', undefined, undefined, workspace);
    const adapter = runtime.adapter('codex');
    const session = runtime.openSession(
      adapter.createSessionInput({
        hostSessionId: 'codex',
        workspacePath: workspace,
      }),
    );
    const { eventId } = runtime.postMessage({
      sessionId: session.id,
      body: 'work',
    });
    const spy = vi
      .spyOn(adapter, 'materializeHookState')
      .mockImplementationOnce(() => {
        throw new Error('projection failed');
      });
    try {
      expect(() => runtime.reserveDelivery(session.id, 'post-compact')).toThrow(
        'projection failed',
      );
    } finally {
      spy.mockRestore();
    }
    const reservation = runtime.reserveDelivery(session.id, 'post-compact');
    expect(reservation?.claim.events.map((event) => event.eventId)).toContain(
      eventId,
    );
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});
