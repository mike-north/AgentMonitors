/** Model delayed daemon connections and an stdout consumer that never completes. */
const net = require('node:net');
const { EventEmitter } = require('node:events');
const { appendFileSync } = require('node:fs');
const { registerHooks } = require('node:module');
const { pathToFileURL } = require('node:url');

const commitMode = process.env.CODEX_TEST_COMMIT_MODE;
const sessionTimestamp = '2026-01-01T00:00:00.000Z';

function record(event) {
  appendFileSync(process.env.CODEX_TEST_REQUESTS, `${event}\n`);
}

// The preload socket needs the method before it can simulate a connection
// failure. Expose it at the IPC dial site in this child process only.
const cliUrl = pathToFileURL(process.argv[1]).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== cliUrl) return result;
    const source = String(result.source);
    const connect = 'socket.connect(socketPath);';
    if (source.split(connect).length !== 2)
      throw new Error('Expected one built CLI IPC dial site');
    return {
      ...result,
      source: source.replace(
        connect,
        'socket.connect(socketPath, request.method);',
      ),
    };
  },
});

// Instantiate standard streams before replacing the socket constructor.
void process.stdin;
void process.stderr;
const stdout = process.stdout;
const writeStdout = stdout.write.bind(stdout);
stdout.write = (...args) => {
  record('stdout.write');
  return commitMode ? writeStdout(...args) : true;
};
net.Socket = class extends EventEmitter {
  setTimeout() {
    return this;
  }
  setEncoding() {
    return this;
  }
  connect(_socketPath, method) {
    if (
      method === 'hook.commit' &&
      (commitMode === 'unsent' || commitMode === 'connect-error')
    ) {
      record(`commit.fault.${commitMode}`);
      if (commitMode === 'connect-error') {
        queueMicrotask(() =>
          this.emit('error', new Error('connection refused')),
        );
      }
      return this;
    }
    setTimeout(() => this.emit('connect'), 45);
    return this;
  }
  write(data) {
    const request = JSON.parse(data);
    record(request.method);
    if (request.method === 'hook.commit' && commitMode === 'reply-lost') {
      record('commit.fault.reply-lost');
      return true;
    }
    if (
      request.method === 'hook.release' &&
      process.env.CODEX_TEST_STALL_RELEASE === '1'
    )
      return true;
    const result = {
      ping: { ok: true, protocol: 1 },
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
      'hook.preview': [],
      'hook.release': { ok: true },
    }[request.method];
    const respond = () => {
      if (request.method === 'hook.release') record('release.reply');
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
