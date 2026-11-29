/** Bounded JSON-RPC over the Codex app-server's WebSocket Unix control socket. */
import { isAbsolute } from 'node:path';
import type { Duplex } from 'node:stream';

import { Client, WebSocket, buildConnector } from 'undici';
import { z } from 'zod';

/** The HTTP authority is local framing only. The dispatcher dials the Unix socket. */
const AUTHORITY = 'localhost';
const MAX_INCOMING_BYTES = 1024 * 1024;
const RPC_TIMEOUT_MS = 5000;
const notification = z.object({
  method: z.string().min(1),
  jsonrpc: z.literal('2.0').optional(),
});
const response = z.object({
  id: z.number().int(),
  jsonrpc: z.literal('2.0').optional(),
  result: z.unknown(),
});
const rejection = z.object({
  id: z.number().int(),
  jsonrpc: z.literal('2.0').optional(),
  error: z.object({ code: z.number().int(), message: z.string() }),
});

/** @internal A valid RPC rejection leaves the control connection usable for revalidation. */
export class CodexRequestRejectedError extends Error {}
const initializeResult = z.object({
  codexHome: z.string(),
  platformFamily: z.string(),
  platformOs: z.string(),
  userAgent: z.string().min(1),
});

/** Only these calls belong to delivery. Peer requests never receive permission or a reply. */
type ControlMethod =
  | 'initialize'
  | 'thread/loaded/list'
  | 'thread/read'
  | 'turn/steer'
  | 'thread/inject_items';

/** @internal Own one initialized connection and at most one outstanding request. */
export class CodexControl {
  private readonly client: Client;
  private readonly socket: WebSocket;
  private pending:
    | { id: number; resolve: (value: unknown) => void }
    | undefined;
  private nextId = 0;
  private closed = false;
  private rejectWait: ((error: Error) => void) | undefined;
  private wire: Duplex | undefined;

  constructor(
    socketPath: string,
    private readonly onClose: () => void,
    private readonly timeoutMs = RPC_TIMEOUT_MS,
  ) {
    if (!isAbsolute(socketPath) || socketPath.includes('\0')) {
      throw new Error('Invalid Codex control socket path');
    }
    const connect = buildConnector({
      socketPath,
      timeout: Math.min(timeoutMs, RPC_TIMEOUT_MS),
    });
    this.client = new Client(`http://${AUTHORITY}`, {
      connect: (options, callback) => {
        connect(options, (error, socket) => {
          if (!socket) {
            callback(error, null);
            return;
          }
          this.wire = socket;
          if (this.closed) socket.destroy();
          callback(null, socket);
        });
      },
      webSocket: { maxPayloadSize: MAX_INCOMING_BYTES },
    });
    this.socket = new WebSocket(`ws://${AUTHORITY}/`, {
      dispatcher: this.client,
    });
    this.socket.addEventListener('close', () => {
      this.close();
    });
    this.socket.addEventListener('error', () => {
      this.close();
    });
    this.socket.addEventListener('message', ({ data }) => {
      this.receive(data);
    });
  }

  /** Initialize on every connection before using any thread or delivery method. */
  async initialize(): Promise<void> {
    await this.bounded<undefined>((resolve) => {
      this.socket.addEventListener(
        'open',
        () => {
          resolve(undefined);
        },
        { once: true },
      );
    });
    initializeResult.parse(
      await this.request('initialize', {
        clientInfo: { name: 'agentmonitors', version: '1' },
        capabilities: { experimentalApi: true },
      }),
    );
    this.socket.send(JSON.stringify({ method: 'initialized' }));
  }

  /** Start a fresh correlation ID. A timeout retires the connection and every late reply. */
  request(
    method: ControlMethod,
    params: object,
    deadline = Infinity,
  ): Promise<unknown> {
    const id = ++this.nextId;
    const frame = JSON.stringify({ id, method, params });
    return this.bounded((resolve) => {
      this.pending = { id, resolve };
      this.socket.send(frame);
    }, deadline);
  }

  /** Retire the socket even if the peer never completes a WebSocket close handshake. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectWait?.(new Error('Codex control request failed'));
    // The dispatcher relinquishes upgraded sockets. Destroy the underlying
    // wire directly so shutdown never waits on a peer's close handshake.
    this.wire?.destroy();
    void this.client.destroy().catch(() => {
      // The wire has already been retired, including after an upgrade.
    });
    this.onClose();
  }

  /** Accept only the matching response or a notification with no request ID. */
  private receive(data: unknown): void {
    if (this.closed) return;
    try {
      if (
        typeof data !== 'string' ||
        Buffer.byteLength(data) > MAX_INCOMING_BYTES
      ) {
        this.close();
        return;
      }
      const message: unknown = JSON.parse(data);
      if (
        typeof message !== 'object' ||
        message === null ||
        Array.isArray(message)
      ) {
        this.close();
        return;
      }
      if (
        !Object.hasOwn(message, 'id') &&
        !Object.hasOwn(message, 'result') &&
        !Object.hasOwn(message, 'error') &&
        notification.safeParse(message).success
      )
        return;
      const rejected = rejection.safeParse(message);
      if (
        rejected.success &&
        rejected.data.id === this.pending?.id &&
        !Object.hasOwn(message, 'result') &&
        !Object.hasOwn(message, 'method')
      ) {
        this.pending = undefined;
        this.rejectWait?.(
          new CodexRequestRejectedError('Codex rejected the request'),
        );
        return;
      }
      const result = response.safeParse(message);
      if (
        !result.success ||
        this.pending?.id !== result.data.id ||
        !Object.hasOwn(message, 'result') ||
        Object.hasOwn(message, 'error') ||
        Object.hasOwn(message, 'method')
      ) {
        this.close();
        return;
      }
      const pending = this.pending;
      this.pending = undefined;
      pending.resolve(result.data.result);
    } catch {
      this.close();
    }
  }

  /** Cap both host latency and the caller's remaining reservation lifetime. */
  private async bounded<T>(
    begin: (resolve: (value: T) => void) => void,
    deadline = Infinity,
  ): Promise<T> {
    const now = Date.now();
    const deadlineAt = Math.min(
      now + this.timeoutMs,
      now + RPC_TIMEOUT_MS,
      deadline,
    );
    const remaining = deadlineAt - now;
    if (this.isClosed() || this.rejectWait || remaining <= 0) {
      throw new Error('Codex control request unavailable');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await new Promise<T>((resolve, reject) => {
        this.rejectWait = reject;
        timer = setTimeout(() => {
          this.close();
        }, remaining);
        begin(resolve);
      });
      if (this.isClosed() || Date.now() >= deadlineAt) {
        this.close();
        throw new Error('Codex response is too late');
      }
      return result;
    } finally {
      clearTimeout(timer);
      this.rejectWait = undefined;
      this.pending = undefined;
    }
  }

  /** Socket events can close the connection while a request is awaiting acceptance. */
  private isClosed(): boolean {
    return this.closed;
  }
}
