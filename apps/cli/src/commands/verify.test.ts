/**
 * Unit tests for internal `verify` command helpers (issue #399).
 *
 * @see docs/specs/005-cli-reference.md §16
 */
import { describe, it, expect, vi } from 'vitest';
import type { Stage } from '../verify-report.js';
import { readTransportHeartbeatsResult } from '../transport-heartbeat.js';
import { appendDaemonCrashStage, workspaceChannelRoute } from './verify.js';

vi.mock('../transport-heartbeat.js', { spy: true });

describe('workspaceChannelRoute', () => {
  it('reports unavailable when a channel record cannot be read after listing the registry', () => {
    const read = vi.mocked(readTransportHeartbeatsResult);
    read.mockReturnValueOnce({
      records: [],
      newerSchemaPresent: false,
      readFailed: false,
      unreadableChannelRecord: true,
    });
    expect(workspaceChannelRoute(process.cwd(), new Date())).toBe(
      'unavailable',
    );
  });

  it('reports unavailable when a newer heartbeat has unknown transport and binding', () => {
    vi.mocked(readTransportHeartbeatsResult).mockReturnValueOnce({
      records: [],
      newerSchemaPresent: true,
      readFailed: false,
    });

    expect(workspaceChannelRoute(process.cwd(), new Date())).toBe(
      'unavailable',
    );
  });

  it.each([
    [true, 'unavailable'],
    [false, 'not-running'],
  ] as const)(
    'distinguishes registry read failure (%s) from absence',
    (readFailed, expected) => {
      const read = vi.mocked(readTransportHeartbeatsResult);
      read.mockReturnValueOnce({
        records: [],
        newerSchemaPresent: false,
        readFailed,
      });
      expect(workspaceChannelRoute(process.cwd(), new Date())).toBe(expected);
    },
  );
});

describe('appendDaemonCrashStage', () => {
  it('names the stage that was in flight, not the last completed stage', () => {
    // The daemon died while the `observe` phase was polling; `baseline` was the
    // last COMPLETED stage. A prior version read `stages[stages.length - 1]`
    // and wrongly blamed `baseline` (off-by-one) — and duplicated its name.
    const stages: Stage[] = [
      { name: 'daemon', status: 'pass' },
      { name: 'session', status: 'pass' },
      { name: 'baseline', status: 'pass' },
    ];

    appendDaemonCrashStage(stages, 'observe');

    const failed = stages.filter((s) => s.status === 'fail');
    expect(failed).toHaveLength(1);
    // The failed stage is the in-flight one…
    expect(failed[0]?.name).toBe('observe');
    // …and the last completed stage was not duplicated.
    expect(stages.filter((s) => s.name === 'baseline')).toHaveLength(1);
  });

  it('carries the daemon-exited detail on the failed stage', () => {
    const stages: Stage[] = [{ name: 'daemon', status: 'pass' }];
    appendDaemonCrashStage(stages, 'materialize');
    expect(stages.at(-1)).toEqual({
      name: 'materialize',
      status: 'fail',
      detail: 'daemon exited',
    });
  });
});
