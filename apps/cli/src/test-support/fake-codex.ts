/** Scriptable Unix WebSocket app-server with independent pinned request validation. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Duplex } from 'node:stream';

import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { Ajv } from 'ajv';
import { z } from 'zod';

/** Recorded request parameters come from the actual client wire, including routing and input. */
const request = z.object({
  id: z.number().int().optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).default({}),
});
type Request = z.infer<typeof request>;
type Failure =
  | 'error'
  | 'disconnect'
  | 'malformed'
  | 'bad-json'
  | 'timeout'
  | 'wrong-turn'
  | 'oversized';
interface Thread {
  cwd: string;
  turnId?: string;
  readId?: string;
  oversizedHistory?: boolean;
}

/** Cap the fixture's input even when a client declares a 64-bit frame length. */
const MAX_CLIENT_FRAME_BYTES = 1024 * 1024;

const schemas: Readonly<Record<string, string>> = {
  initialize: 'v1/InitializeParams.json',
  'thread/loaded/list': 'v2/ThreadLoadedListParams.json',
  'thread/read': 'v2/ThreadReadParams.json',
  'turn/steer': 'v2/TurnSteerParams.json',
  'thread/inject_items': 'v2/ThreadInjectItemsParams.json',
  'turn/start': 'v2/TurnStartParams.json',
};
// Validate the pinned unsigned formats over integers that JSON can carry
// without precision loss. uint32 has a narrower maximum than a JSON-safe uint.
const ajv = new Ajv({ strict: false, allErrors: true });
ajv.addFormat('uint', {
  type: 'number',
  validate: (value: number) => Number.isSafeInteger(value) && value >= 0,
});
ajv.addFormat('uint32', {
  type: 'number',
  validate: (value: number) =>
    Number.isInteger(value) && value >= 0 && value <= 0xffff_ffff,
});
const validator = new AjvJsonSchemaValidator(ajv);
const validators = new Map(
  Object.entries(schemas).map(([method, file]) => [
    method,
    validator.getValidator(
      z
        .object({})
        .loose()
        .parse(
          JSON.parse(
            readFileSync(
              new URL(
                `../../../../experiments/host-probe/schema/codex/0.172.0/${file}`,
                import.meta.url,
              ),
              'utf8',
            ),
          ),
        ),
    ),
  ]),
);

/** @internal Validate requests with the same pinned schemas used by the fake receiver. */
export function validateCodexRequestParams(method: string, params: unknown) {
  return validators.get(method)?.(params);
}

/** Encode an unmasked server text frame including the extended lengths used by cap tests. */
function textFrame(value: string): Buffer {
  const bytes = Buffer.from(value);
  const header = Buffer.alloc(
    bytes.length < 126 ? 2 : bytes.length <= 0xffff ? 4 : 10,
  );
  header[0] = 0x81;
  if (header.length === 2) header[1] = bytes.length;
  if (header.length === 4) {
    header[1] = 126;
    header.writeUInt16BE(bytes.length, 2);
  }
  if (header.length === 10) {
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(bytes.length), 2);
  }
  return Buffer.concat([header, bytes]);
}

/** @internal Only a fixture-owned socket is ever listened on or accepted here. */
export class FakeCodex {
  readonly wire: Request[] = [];
  readonly surfaces: Request[] = [];
  readonly deliveryFrameLengths: number[] = [];
  readonly threads = new Map<string, Thread>();
  failure: Failure | undefined;
  /** Reject binding reads while keeping the control connection alive. */
  rejectThreadRead = false;
  beforeDelivery: (() => void | Promise<void>) | undefined;
  private readonly sockets = new Set<Duplex>();
  private validationError?: Error;
  private lateReply: ((accepted: boolean) => boolean) | undefined;
  private readonly server = createServer()
    .on('upgrade', (request, socket, head) => {
      const key = request.headers['sec-websocket-key'];
      if (typeof key !== 'string' || request.url !== '/') {
        socket.destroy();
        return;
      }
      const accept = createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        [
          'HTTP/1.1 101 Switching Protocols',
          'Connection: Upgrade',
          'Upgrade: websocket',
          `Sec-WebSocket-Accept: ${accept}`,
          '',
          '',
        ].join('\r\n'),
      );
      let pending = Buffer.alloc(0);
      let initialized = false;
      let hasInitializedResponse = false;
      const consume = (part: Buffer) => {
        pending = Buffer.concat([pending, part]);
        while (pending.length >= 2) {
          const opcode = pending.readUInt8(0);
          const indicator = pending.readUInt8(1);
          if (opcode === 0x88) {
            socket.end(Buffer.from([0x88, 0]));
            return;
          }
          const sizeTag = indicator & 0x7f;
          const offset = sizeTag === 127 ? 10 : sizeTag === 126 ? 4 : 2;
          if (pending.length < offset + 4) return;
          const extended =
            sizeTag === 127
              ? pending.readBigUInt64BE(2)
              : BigInt(sizeTag === 126 ? pending.readUInt16BE(2) : sizeTag);
          if (
            opcode !== 0x81 ||
            !(indicator & 0x80) ||
            extended > BigInt(MAX_CLIENT_FRAME_BYTES)
          ) {
            this.validationError = new Error(
              'Unexpected client WebSocket frame',
            );
            socket.destroy();
            return;
          }
          const length = Number(extended);
          const end = offset + 4 + length;
          if (pending.length < end) return;
          const mask = pending.subarray(offset, offset + 4);
          const text = pending.subarray(offset + 4, end);
          pending = pending.subarray(end);
          for (let i = 0; i < text.length; i++)
            text.writeUInt8(text.readUInt8(i) ^ mask.readUInt8(i % 4), i);
          void this.handle(text, socket, initialized, hasInitializedResponse)
            .then((method) => {
              if (method === 'initialize') hasInitializedResponse = true;
            })
            .catch((error: unknown) => {
              this.validationError =
                error instanceof Error ? error : new Error(String(error));
              socket.destroy();
            });
          // The notification can share a TCP chunk with the first read request.
          if (requestMethod(text) === 'initialized') initialized = true;
        }
      };
      socket.on('data', consume);
      if (head.length > 0) consume(head);
    })
    .on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => {
        this.sockets.delete(socket);
      });
      socket.on('error', () => {
        socket.destroy();
      });
    });

  constructor(private readonly socketPath: string) {}

  get deliveries(): Request[] {
    return this.wire.filter(
      ({ method }) =>
        method === 'turn/steer' ||
        method === 'turn/start' ||
        method === 'thread/inject_items',
    );
  }

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      const failed = (error: Error) => {
        this.server.off('listening', ready);
        reject(error);
      };
      const ready = () => {
        this.server.off('error', failed);
        resolve();
      };
      this.server.once('error', failed);
      this.server.once('listening', ready);
      this.server.listen(this.socketPath);
    });
  }

  async close(): Promise<void> {
    const closed = this.server.listening
      ? new Promise<void>((resolve, reject) => {
          this.server.close((error) => {
            if (error) reject(error);
            else resolve();
          });
        })
      : Promise.resolve();
    for (const socket of this.sockets) socket.destroy();
    await closed;
    if (this.validationError) throw this.validationError;
  }

  /** Distinguish arrival on the wire from an acceptance currently held by the host. */
  get hasHeldDelivery(): boolean {
    return this.lateReply !== undefined;
  }

  /** Acceptance may happen independently of whether the old connection can still report it. */
  replyLate(accepted = false): boolean {
    const reply = this.lateReply;
    this.lateReply = undefined;
    return reply?.(accepted) ?? false;
  }

  /** Handle independently validated RPC and model state at acceptance time. */
  private async handle(
    text: Buffer,
    socket: Duplex,
    initialized: boolean,
    hasInitializedResponse: boolean,
  ): Promise<string> {
    const decoded: unknown = JSON.parse(text.toString());
    const message = request.parse(decoded);
    const { id, method, params } = message;
    this.wire.push(message);
    if (method === 'initialized') {
      if (
        !hasInitializedResponse ||
        initialized ||
        id !== undefined ||
        Object.hasOwn(z.object({}).loose().parse(decoded), 'params')
      ) {
        throw new Error('Invalid initialized notification');
      }
      return method;
    }
    const result = validateCodexRequestParams(method, params);
    if (
      id === undefined ||
      !result?.valid ||
      (method !== 'initialize' && !initialized)
    ) {
      throw new Error(
        `Invalid pinned request ${method}: ${JSON.stringify(result)}`,
      );
    }
    const send = (result: unknown) => {
      if (socket.destroyed) return false;
      socket.write(textFrame(JSON.stringify({ id, result })));
      return true;
    };
    const reject = () =>
      socket.write(
        textFrame(
          JSON.stringify({
            id,
            error: {
              code: -32000,
              message: 'Cannot apply at current turn state',
            },
          }),
        ),
      );
    const threadId = z.string().safeParse(params['threadId']);
    if (method === 'initialize') {
      send({
        codexHome: '/fixture',
        platformFamily: 'unix',
        platformOs: 'test',
        userAgent: 'codex/0.172.0 test',
      });
    } else if (method === 'thread/loaded/list') {
      send({ data: [...this.threads.keys()], nextCursor: null });
    } else if (method === 'thread/read') {
      const thread = threadId.success
        ? this.threads.get(threadId.data)
        : undefined;
      if (!thread || this.rejectThreadRead) reject();
      else if (thread.oversizedHistory && params['includeTurns'] === true)
        send({
          thread: {
            id: params['threadId'],
            cwd: thread.cwd,
            status: { type: 'active' },
            turns: [
              {
                id: thread.turnId,
                status: 'inProgress',
                items: ['x'.repeat(MAX_CLIENT_FRAME_BYTES)],
              },
            ],
          },
        });
      else
        send({
          thread: {
            id: thread.readId ?? params['threadId'],
            cwd: thread.cwd,
            status: { type: thread.turnId ? 'active' : 'idle' },
            turns: thread.turnId
              ? [{ id: thread.turnId, status: 'inProgress' }]
              : [],
          },
        });
    } else {
      this.deliveryFrameLengths.push(text.length);
      await this.beforeDelivery?.();
      const thread = threadId.success
        ? this.threads.get(threadId.data)
        : undefined;
      const reply = method === 'turn/steer' ? { turnId: thread?.turnId } : {};
      if (this.failure === 'disconnect') socket.destroy();
      else if (this.failure === 'malformed')
        socket.write(Buffer.from([0x83, 0]));
      else if (this.failure === 'bad-json') socket.write(textFrame('{'));
      else if (this.failure === 'wrong-turn')
        send({ turnId: 'unexpected-turn' });
      else if (this.failure === 'oversized')
        socket.write(textFrame('x'.repeat(1024 * 1024 + 1)));
      else if (this.failure === 'timeout')
        this.lateReply = (accepted) => {
          if (accepted) this.surfaces.push(message);
          return send(reply);
        };
      else if (
        this.failure === 'error' ||
        !thread ||
        (method === 'turn/steer'
          ? thread.turnId !== params['expectedTurnId']
          : Boolean(thread.turnId))
      )
        reject();
      else {
        this.surfaces.push(message);
        send(reply);
      }
    }
    return method;
  }
}

/** Recognize the connection-local initialization barrier without trusting other fields. */
function requestMethod(text: Buffer): string | undefined {
  try {
    return request.safeParse(JSON.parse(text.toString())).data?.method;
  } catch {
    return undefined;
  }
}
