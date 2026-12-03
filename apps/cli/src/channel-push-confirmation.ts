/**
 * Host confirmation that a channel push reached the Claude Code session
 * (006 §4.5.2).
 *
 * A resolved `notification()` is not evidence: a host with no channel
 * listener drops the event and still reports success (006 §12.6). The channel
 * therefore commits a delivery only once the host's own record shows it
 * accepted the push. Claude Code 2.1.335 appends a channel-origin user entry
 * to the session transcript. The Claude adapter matches its server and
 * delivery id with {@link scanClaudeTranscriptForChannelPush}.
 *
 * This module is the file-system half of that check, and is deliberately
 * narrow:
 *
 * - **Read-only.** The transcript is opened read-only, never created, and
 *   never through a symlink.
 * - **Only appended bytes.** The read offset is the file's size just before
 *   the push; nothing earlier is ever read.
 * - **Bounded.** At most {@link CHANNEL_CONFIRM_MAX_SCAN_BYTES} are scanned and
 *   send and confirmation share {@link CHANNEL_CONFIRM_BOUND_MS}, well
 *   inside the delivery reservation's ceiling.
 * - **Nothing kept.** Bytes are scanned and dropped; nothing from the
 *   transcript is stored, logged or returned.
 *
 * A missing source prevents a send. An evidence failure after sending leaves
 * the push unconfirmed and returns the monitor work to the hook path (PP1).
 */

import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from 'node:fs';
import { scanClaudeTranscriptForChannelPush } from '@agentmonitors/core';
import { readHostTranscriptPath } from './host-evidence-record.js';

/**
 * Time available for both sending a push and observing the host's evidence.
 * This leaves time to release the rows within the 30-second delivery lease.
 */
export const CHANNEL_CONFIRM_BOUND_MS = 5_000;

/** Interval between reads of the transcript's appended bytes while waiting. */
export const CHANNEL_CONFIRM_POLL_MS = 200;

/**
 * Upper bound on transcript bytes scanned for one push. A busy session can
 * append large tool results while the push is in flight; past this cap the
 * push is treated as unconfirmed rather than reading without limit.
 */
export const CHANNEL_CONFIRM_MAX_SCAN_BYTES = 8 * 1024 * 1024;

/**
 * Whether a send failed outright or produced usable host evidence in time.
 * @internal
 */
export type ChannelPushResult = 'confirmed' | 'unconfirmed' | 'push-failed';

/**
 * An opened evidence source, owned by a single delivery cycle.
 * @internal
 */
export interface PendingChannelConfirmation {
  /** Send once and confirm within a single deadline. */
  wait(push: () => Promise<void>): Promise<ChannelPushResult>;
  /** Release the descriptor even if the cycle never reaches the send. */
  close(): void;
}

/**
 * Opens the session's evidence source before any delivery work is reserved.
 * A missing or unreadable source leaves the delivery available to hooks.
 */
export interface ChannelPushConfirmer {
  begin(deliveryId: string): PendingChannelConfirmation | undefined;
}

/** Tuning and clock seams; production uses the module defaults. */
export interface TranscriptConfirmerOptions {
  boundMs?: number;
  pollMs?: number;
  maxScanBytes?: number;
  /** Resolves the transcript path for the session (defaults to the hook record). */
  resolveTranscriptPath?: (hostSessionId: string) => string | undefined;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Read-only, never following a symlink, and never blocking: `O_NONBLOCK` makes
 * opening a FIFO swapped over the transcript return at once, so the `fstat`
 * check rejects it instead of the open waiting for a writer and stalling the
 * whole channel process. Where the platform lacks a flag, the `lstat` and
 * `fstat` checks stand alone.
 */
const OPEN_FLAGS =
  constants.O_RDONLY |
  (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0) |
  (typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0);

/** Open a regular transcript and pin its identity for the delivery cycle. */
function openTranscript(transcriptPath: string): number | undefined {
  let fd: number | undefined;
  try {
    const named = lstatSync(transcriptPath, { bigint: true });
    if (!named.isFile()) return undefined;
    fd = openSync(transcriptPath, OPEN_FLAGS);
    if (sameTranscript(named, fstatSync(fd, { bigint: true }))) return fd;
  } catch {
    // A missing or unreadable transcript cannot serve as evidence.
  }
  if (fd !== undefined) closeTranscript(fd);
  return undefined;
}

/** Verify that the path still names the regular file held by the descriptor. */
function sameTranscript(named: BigIntStats, opened: BigIntStats): boolean {
  return (
    named.isFile() &&
    opened.isFile() &&
    named.dev === opened.dev &&
    named.ino === opened.ino
  );
}

/** Loss of the path or an identity change invalidates the saved offset. */
function transcriptSize(
  fd: number,
  transcriptPath: string,
): number | undefined {
  try {
    const opened = fstatSync(fd, { bigint: true });
    const named = lstatSync(transcriptPath, { bigint: true });
    const size = Number(opened.size);
    return sameTranscript(named, opened) && Number.isSafeInteger(size)
      ? size
      : undefined;
  } catch {
    return undefined;
  }
}

/** Close a read-only descriptor on every terminal path. */
function closeTranscript(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Closing a read-only descriptor cannot lose data.
  }
}

/**
 * Read appended bytes through the already opened descriptor. Missing,
 * replaced or truncated transcripts supply no evidence.
 */
function readAppended(
  fd: number,
  transcriptPath: string,
  offset: number,
  limit: number,
): Buffer | undefined {
  try {
    const size = transcriptSize(fd, transcriptPath);
    if (size === undefined || size < offset) return undefined;
    const length = Math.min(size - offset, limit);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, offset + read);
      if (n === 0) break;
      read += n;
    }
    return buffer.subarray(0, read);
  } catch {
    return undefined;
  }
}

/**
 * Confirm a Claude Code push using a channel-origin transcript entry from the
 * MCP server serving the bound session.
 */
export function createTranscriptConfirmer(
  hostSessionId: string,
  serverName: string,
  options: TranscriptConfirmerOptions = {},
): ChannelPushConfirmer {
  const boundMs = options.boundMs ?? CHANNEL_CONFIRM_BOUND_MS;
  const pollMs = options.pollMs ?? CHANNEL_CONFIRM_POLL_MS;
  const maxScanBytes = options.maxScanBytes ?? CHANNEL_CONFIRM_MAX_SCAN_BYTES;
  const resolvePath = options.resolveTranscriptPath ?? readHostTranscriptPath;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? (() => performance.now());

  return {
    begin(deliveryId) {
      const transcriptPath = resolvePath(hostSessionId);
      if (transcriptPath === undefined) return undefined;
      const fd = openTranscript(transcriptPath);
      if (fd === undefined) return undefined;
      let closed = false;

      return {
        close() {
          if (closed) return;
          closed = true;
          closeTranscript(fd);
        },
        async wait(push) {
          if (closed) return 'unconfirmed';
          const startSize = transcriptSize(fd, transcriptPath);
          if (startSize === undefined) return 'unconfirmed';
          const deadline = now() + boundMs;
          const withinDeadline = () => !closed && now() < deadline;
          const attempt = async (): Promise<ChannelPushResult> => {
            try {
              await push();
            } catch {
              return withinDeadline() ? 'push-failed' : 'unconfirmed';
            }
            let offset = startSize;
            let scanned = 0;
            // A late send or delayed poll cannot revive the reservation.
            while (withinDeadline()) {
              const appended = readAppended(
                fd,
                transcriptPath,
                offset,
                maxScanBytes - scanned,
              );
              if (appended === undefined) return 'unconfirmed';
              const result = scanClaudeTranscriptForChannelPush(appended, {
                deliveryId,
                hostSessionId,
                serverName,
              });
              if (result.confirmed) {
                const size = transcriptSize(fd, transcriptPath);
                return size !== undefined &&
                  size >= offset + result.consumedBytes &&
                  withinDeadline()
                  ? 'confirmed'
                  : 'unconfirmed';
              }
              offset += result.consumedBytes;
              scanned += result.consumedBytes;
              // A partial line that fills the remaining budget cannot complete.
              if (
                scanned >= maxScanBytes ||
                (result.consumedBytes === 0 &&
                  appended.length >= maxScanBytes - scanned)
              )
                return 'unconfirmed';
              const remaining = deadline - now();
              if (remaining <= 0) return 'unconfirmed';
              await sleep(Math.min(pollMs, remaining));
            }
            return 'unconfirmed';
          };
          // A backpressured send may never settle. The deadline releases the
          // caller independently, and the clock also rejects late evidence if
          // the event loop processes it before the timer callback.
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<ChannelPushResult>((resolve) => {
            timer = setTimeout(() => {
              resolve('unconfirmed');
            }, boundMs);
          });
          try {
            return await Promise.race([attempt(), timeout]);
          } finally {
            clearTimeout(timer);
          }
        },
      };
    },
  };
}
