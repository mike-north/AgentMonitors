/** Model delayed daemon connections and an stdout consumer that never completes. */
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { appendFileSync } = require('node:fs');

// Instantiate standard streams before replacing the socket constructor.
void process.stdin;
void process.stderr;
void process.stdout;
if (!process.env.CODEX_TEST_COMMIT_MODE) process.stdout.write = () => true;
const sessionTimestamp = '2026-01-01T00:00:00.000Z';
let connections = 0;
net.Socket = class extends EventEmitter {
  setTimeout() {
    return this;
  }
  setEncoding() {
    return this;
  }
  connect() {
    connections += 1;
    if (connections === 5 && process.env.CODEX_TEST_COMMIT_MODE === 'unsent')
      return this;
    if (
      connections === 5 &&
      process.env.CODEX_TEST_COMMIT_MODE === 'connect-error'
    ) {
      queueMicrotask(() => this.emit('error', new Error('connection refused')));
      return this;
    }
    setTimeout(() => this.emit('connect'), 45);
    return this;
  }
  write(data) {
    const request = JSON.parse(data);
    appendFileSync(process.env.CODEX_TEST_REQUESTS, `${request.method}\n`);
    if (
      request.method === 'hook.commit' &&
      process.env.CODEX_TEST_COMMIT_MODE === 'reply-lost'
    )
      return true;
    if (
      request.method === 'hook.release' &&
      process.env.CODEX_TEST_STALL_RELEASE === '1'
    )
      return true;
    const result = {
      ping: true,
      'session.list': [
        {
          id: 'runtime-session',
          hostSessionId: 'host',
          adapter: 'codex',
          agentIdentity: 'codex',
          role: 'lead',
          hookStatePath: 'hook-state.json',
          status: 'active',
          baselineAt: sessionTimestamp,
          lastActiveAt: sessionTimestamp,
          createdAt: sessionTimestamp,
          updatedAt: sessionTimestamp,
        },
      ],
      'hook.diagnose': {
        sessionId: 'runtime-session',
        lifecycle: 'post-compact',
        unreadCounts: { low: 0, normal: 1, high: 0, total: 1 },
        holds: [],
      },
      'hook.reserve': {
        reservationId: 'reservation',
        canWake: false,
        expiresAt: Date.now() + 5_000,
        claim: {
          sessionId: 'runtime-session',
          mode: 'recap',
          urgency: 'normal',
          lifecycle: 'post-compact',
          message: 'work',
          unreadCounts: { low: 0, normal: 1, high: 0, total: 1 },
          events: [],
        },
      },
      'hook.release': { ok: true },
    }[request.method];
    const respond = () => {
      if (request.method === 'hook.release')
        appendFileSync(process.env.CODEX_TEST_REQUESTS, 'release.reply\n');
      this.emit('data', `${JSON.stringify({ id: request.id, result })}\n`);
    };
    if (request.method === 'hook.release') setTimeout(respond, 40);
    else queueMicrotask(respond);
    return true;
  }
  destroy() {
    return this;
  }
  end() {
    return this;
  }
};
