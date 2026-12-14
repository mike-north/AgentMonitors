/**
 * Tests for the channel's transcript confirmation reader (006 §4.5.2, issue
 * #535): read-only, only bytes appended since the push, bounded, and any
 * failure is "unconfirmed".
 *
 * @see ../../../docs/specs/006-agent-integration.md §4.5.2
 */
import {
  appendFileSync,
  mkdtempSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranscriptConfirmer } from './channel-push-confirmation.js';
import { channelTranscriptLine } from './claude-channel-transcript.test-support.js';

const SESSION = 'b7f2c1d0-0000-4000-8000-000000000001';
const ID = '00112233445566778899aabbccddeeff';

vi.mock('node:fs', { spy: true });

let dir: string;
let transcript: string;

function channelEntry(deliveryId: string): string {
  return channelTranscriptLine(SESSION, deliveryId);
}

/** A confirmer on a virtual clock: each poll's sleep advances time. */
function confirmer(
  options: {
    boundMs?: number;
    maxScanBytes?: number;
    onPoll?: (poll: number) => void;
    serverName?: string;
    resolveTranscriptPath?: () => string | undefined;
  } = {},
) {
  let clock = 0;
  let polls = 0;
  const reader = createTranscriptConfirmer(
    SESSION,
    options.serverName ?? 'agentmonitors',
    {
      resolveTranscriptPath:
        options.resolveTranscriptPath ?? (() => transcript),
      boundMs: options.boundMs ?? 1_000,
      pollMs: 100,
      ...(options.maxScanBytes !== undefined
        ? { maxScanBytes: options.maxScanBytes }
        : {}),
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
        polls += 1;
        options.onPoll?.(polls);
        return Promise.resolve();
      },
    },
  );
  return {
    begin(deliveryId: string) {
      const pending = reader.begin(deliveryId);
      if (!pending) return undefined;
      return {
        async wait(push = () => Promise.resolve()) {
          try {
            return (await pending.wait(push)) === 'confirmed';
          } finally {
            pending.close();
          }
        },
      };
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'agentmon-confirm-'));
  transcript = path.join(dir, `${SESSION}.jsonl`);
  writeFileSync(transcript, '{"type":"user"}\n');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('createTranscriptConfirmer (006 §4.5.2)', () => {
  it.each(['agentmonitors', 'plugin:agentmonitors:agentmonitors'])(
    'confirms once the host appends the entry with source %s for this push',
    async (serverName) => {
      const pending = confirmer({
        serverName,
        onPoll: (poll) => {
          if (poll === 2)
            appendFileSync(
              transcript,
              channelTranscriptLine(SESSION, ID, serverName),
            );
        },
      }).begin(ID);
      expect(pending).toBeDefined();
      await expect(pending?.wait()).resolves.toBe(true);
    },
  );

  it.each(['agentmonitors', 'plugin:other:agentmonitors'])(
    'does not confirm %s for the shipped plugin identity',
    async (serverName) => {
      const pending = confirmer({
        serverName: 'plugin:agentmonitors:agentmonitors',
        onPoll: (poll) => {
          if (poll === 2)
            appendFileSync(
              transcript,
              channelTranscriptLine(SESSION, ID, serverName),
            );
        },
      }).begin(ID);
      await expect(pending?.wait()).resolves.toBe(false);
    },
  );

  it('does not confirm from entries written before the push began', async () => {
    appendFileSync(transcript, channelEntry(ID));
    const pending = confirmer().begin(ID);
    await expect(pending?.wait()).resolves.toBe(false);
  });

  it('rejects a channel entry first observed after the confirmation deadline', async () => {
    const pending = confirmer({
      boundMs: 150,
      onPoll: (poll) => {
        if (poll === 2) appendFileSync(transcript, channelEntry(ID));
      },
    }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(false);
  });

  it('times out unconfirmed when the host writes nothing (no listener)', async () => {
    const pending = confirmer({ boundMs: 500 }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(false);
  });

  it('does not confirm a channel entry for a different push', async () => {
    const pending = confirmer({
      onPoll: () => {
        appendFileSync(
          transcript,
          channelEntry('ffeeddccbbaa99887766554433221100'),
        );
      },
    }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(false);
  });

  it('confirms an entry the host writes in two halves', async () => {
    const line = channelEntry(ID);
    const pending = confirmer({
      onPoll: (poll) => {
        if (poll === 1) appendFileSync(transcript, line.slice(0, 30));
        if (poll === 2) appendFileSync(transcript, line.slice(30));
      },
    }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(true);
  });

  it('reads each byte of a partial transcript line only once across polls', async () => {
    const line = channelEntry(ID);
    const read = vi.mocked(readSync);
    read.mockClear();
    const pending = confirmer({
      maxScanBytes: Buffer.byteLength(line),
      onPoll: (poll) => {
        if (poll === 1) appendFileSync(transcript, line.slice(0, 30));
        if (poll === 4) appendFileSync(transcript, line.slice(30));
      },
    }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(true);
    expect(read.mock.results.map((result) => result.value)).toEqual([
      30,
      Buffer.byteLength(line) - 30,
    ]);
  });

  it('has no evidence source when no transcript path is recorded', () => {
    expect(
      confirmer({ resolveTranscriptPath: () => undefined }).begin(ID),
    ).toBe(undefined);
  });

  it('has no evidence source when the transcript file does not exist', () => {
    unlinkSync(transcript);
    expect(confirmer().begin(ID)).toBeUndefined();
  });

  it('never follows a symlink to the transcript', () => {
    const real = path.join(dir, 'real.jsonl');
    writeFileSync(real, '');
    unlinkSync(transcript);
    symlinkSync(real, transcript);
    expect(confirmer().begin(ID)).toBeUndefined();
  });

  it('is unconfirmed if the transcript is truncated after the push', async () => {
    appendFileSync(transcript, 'x'.repeat(5_000) + '\n');
    const pending = confirmer({
      onPoll: () => {
        truncateSync(transcript, 0);
        appendFileSync(transcript, channelEntry(ID));
      },
    }).begin(ID);
    // The re-written file is shorter than where the push began; a shorter
    // file is a different file, so it proves nothing about this push.
    await expect(pending?.wait()).resolves.toBe(false);
    expect(statSync(transcript).size).toBeLessThan(5_000);
  });

  it('rejects an otherwise matching entry in a replacement transcript', async () => {
    const replacement = path.join(dir, 'replacement.jsonl');
    writeFileSync(replacement, '{"type":"user"}\n' + channelEntry(ID));
    const pending = confirmer().begin(ID);
    await expect(
      pending?.wait(() => {
        renameSync(replacement, transcript);
        return Promise.resolve();
      }),
    ).resolves.toBe(false);
  });

  // The held descriptor stays attached to the original regular file even if
  // the pathname is replaced by a FIFO that has no writer.
  it.skipIf(process.platform === 'win32')(
    'is unconfirmed, without blocking, if a FIFO replaces the transcript while waiting',
    async () => {
      const pending = confirmer({
        onPoll: (poll) => {
          if (poll === 1) {
            unlinkSync(transcript);
            execFileSync('mkfifo', [transcript]);
          }
        },
      }).begin(ID);
      await expect(pending?.wait()).resolves.toBe(false);
    },
  );

  it('is unconfirmed if the transcript disappears while waiting', async () => {
    const pending = confirmer({
      onPoll: () => {
        rmSync(transcript, { force: true });
      },
    }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(false);
  });

  it('stops at the scan cap rather than reading without limit', async () => {
    const pending = confirmer({
      maxScanBytes: 1_024,
      boundMs: 60_000,
      onPoll: (poll) => {
        if (poll === 1) appendFileSync(transcript, `${'y'.repeat(2_000)}\n`);
        if (poll === 2) appendFileSync(transcript, channelEntry(ID));
      },
    }).begin(ID);
    await expect(pending?.wait()).resolves.toBe(false);
  });
});
