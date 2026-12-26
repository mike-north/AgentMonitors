import { describe, it, expect, vi } from 'vitest';
import {
  chmodSync,
  chownSync,
  closeSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  cpSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readLocalState, writeLocalState } from './local-state.js';
import { workspacePaths } from './workspace-paths.js';
import { resolveSocketPath } from './daemon-ipc.js';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    chownSync: vi.fn(actual.chownSync),
    renameSync: vi.fn(actual.renameSync),
  };
});

// DEFAULT_REAP_AFTER_MS is 5 * 60 * 1000 = 300_000 — keep in sync with the module.
const DEFAULT_REAP_AFTER_MS = 5 * 60 * 1_000;

describe('local-state', () => {
  it('returns enabled:false when the file is absent (quick-exit default)', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      expect(readLocalState(ws).enabled).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('round-trips enabled + socket + db + reapAfterMs', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      writeLocalState(ws, {
        enabled: true,
        socket: '/x/a.sock',
        db: '/x/i.db',
        reapAfterMs: 300000,
      });
      const state = readLocalState(ws);
      expect(state).toEqual({
        enabled: true,
        socket: '/x/a.sock',
        db: '/x/i.db',
        reapAfterMs: 300000,
      });
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('treats a present-but-enabled:false file as disabled', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      // Use writeLocalState (which creates `.claude/`) so the test reliably
      // exercises the enabled:false parse path — never throwing on a missing dir.
      writeLocalState(ws, { enabled: false });
      expect(readLocalState(ws).enabled).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // -------------------------------------------------------------------------
  // Negative / edge cases
  // -------------------------------------------------------------------------

  it('returns enabled:false when content does not start with ---', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      mkdirSync(path.join(ws, '.claude'), { recursive: true });
      writeFileSync(
        path.join(ws, '.claude', 'agentmonitors.local.md'),
        'not frontmatter at all\nenabled: true\n',
        'utf-8',
      );
      expect(readLocalState(ws).enabled).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('returns enabled:false when opening --- has no closing ---', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      mkdirSync(path.join(ws, '.claude'), { recursive: true });
      writeFileSync(
        path.join(ws, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\nsocket: /x/a.sock\n(no closing delimiter)',
        'utf-8',
      );
      expect(readLocalState(ws).enabled).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('uses DEFAULT_REAP_AFTER_MS when reap-after-ms is absent', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      // Write a file with no reap-after-ms field
      mkdirSync(path.join(ws, '.claude'), { recursive: true });
      writeFileSync(
        path.join(ws, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\nsocket: /x/a.sock\n---\n',
        'utf-8',
      );
      const state = readLocalState(ws);
      expect(state.reapAfterMs).toBe(DEFAULT_REAP_AFTER_MS);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------
  // lastBootFailureAt (issue #389 review finding 6): distinguishes
  // "this session's own lazy boot failed" from "no session has ever
  // started here" — both otherwise look identical (enabled, no socket).
  // ---------------------------------------------------------------------

  it('round-trips lastBootFailureAt', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      const failedAt = '2026-07-19T14:00:00.000Z';
      writeLocalState(ws, {
        enabled: true,
        reapAfterMs: DEFAULT_REAP_AFTER_MS,
        lastBootFailureAt: failedAt,
      });
      const state = readLocalState(ws);
      expect(state.lastBootFailureAt).toBe(failedAt);
      // Never persisted alongside a socket in real usage (session.ts writes
      // the marker WITHOUT socket/db on failure) — but the parser itself
      // makes no such assumption, so this is purely a marker roundtrip.
      expect(state.socket).toBeUndefined();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('omits lastBootFailureAt from the written file (and reads back undefined) when absent', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      const state = readLocalState(ws);
      expect(state.lastBootFailureAt).toBeUndefined();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('round-trips a socket/db path containing a space', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      const socketWithSpace = '/tmp/my workspace/daemon.sock';
      const dbWithSpace = '/tmp/my workspace/inbox.db';
      writeLocalState(ws, {
        enabled: true,
        socket: socketWithSpace,
        db: dbWithSpace,
        reapAfterMs: 1000,
      });
      const state = readLocalState(ws);
      expect(state.socket).toBe(socketWithSpace);
      expect(state.db).toBe(dbWithSpace);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

/** Claim lifetime is workspace coordination policy, preserved across session rewrites. */
describe('workspace claim TTL', () => {
  it('round-trips an explicit claim-ttl-ms', () => {
    const ws = mkdtempSync(path.join(tmpdir(), 'claim-setting-'));
    try {
      mkdirSync(path.join(ws, '.claude'));
      writeFileSync(
        path.join(ws, '.claude', 'agentmonitors.local.md'),
        '---\nenabled: true\nclaim-ttl-ms: 60000\n---\n',
      );
      const state = readLocalState(ws);
      expect(state.claimTtlMs).toBe('claim-ttl-ms: 60000');
      writeLocalState(ws, { ...state, socket: '/example.sock' });
      expect(readLocalState(ws).claimTtlMs).toBe('claim-ttl-ms: 60000');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it.each([
    '0',
    '-1',
    '1.5',
    'Infinity',
    'true',
    'nope',
    '',
    '"60000"',
    '9007199254740992',
  ])(
    'preserves unapplied raw claim policy %j across coordination rewrites',
    (value) => {
      const ws = mkdtempSync(path.join(tmpdir(), 'claim-setting-'));
      try {
        mkdirSync(path.join(ws, '.claude'));
        writeFileSync(
          path.join(ws, '.claude', 'agentmonitors.local.md'),
          `---\nenabled: true\nclaim-ttl-ms: ${value}\n---\n`,
        );
        const state = readLocalState(ws);
        expect(state.claimTtlMs).toBe(`claim-ttl-ms: ${value}`);
        writeLocalState(ws, { ...state, socket: '/rewritten.sock' });
        expect(readLocalState(ws).claimTtlMs).toBe(`claim-ttl-ms: ${value}`);
        expect(
          readFileSync(
            path.join(ws, '.claude', 'agentmonitors.local.md'),
            'utf8',
          ),
        ).toContain(`claim-ttl-ms: ${value}\n`);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    },
  );
});

/** Policy field fidelity includes its separator, indentation and trailing whitespace. */
it.each(['claim-ttl-ms: 0 \t', '\tclaim-ttl-ms \t:\t60000  \t'])(
  'preserves the complete policy field bytes %j while normalizing other fields',
  (policyLine) => {
    const ws = mkdtempSync(path.join(tmpdir(), 'claim-bytes-'));
    const file = path.join(ws, '.claude', 'agentmonitors.local.md');
    try {
      mkdirSync(path.dirname(file));
      writeFileSync(
        file,
        `---\nenabled: true \t\nsocket: /example.sock \t\n${policyLine}\n---\n`,
      );
      const state = readLocalState(ws);
      expect(state.enabled).toBe(true);
      expect(state.socket).toBe('/example.sock');
      writeLocalState(ws, state);
      const lines = readFileSync(file, 'utf8').split('\n');
      expect(lines.find((line) => line.includes('claim-ttl-ms'))).toBe(
        policyLine,
      );
      expect(lines).toContain('enabled: true');
      expect(lines).toContain('socket: /example.sock');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  },
);

/** Concurrent hooks read this file while `session start` rewrites it. */
describe('state file replacement', () => {
  const withWorkspace = (run: (ws: string, file: string) => void): void => {
    const ws = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      run(ws, path.join(ws, '.claude', 'agentmonitors.local.md'));
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  };

  it('never changes the content a reader already has open', () => {
    withWorkspace((ws, file) => {
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      const before = readFileSync(file, 'utf8');
      const reader = openSync(file, 'r');
      try {
        writeLocalState(ws, { enabled: true, socket: '/x/b.sock' });
        expect(readFileSync(reader, 'utf8')).toBe(before);
      } finally {
        closeSync(reader);
      }
      expect(readLocalState(ws).socket).toBe('/x/b.sock');
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    });
  });

  it('skips an unchanged write but still tightens the mode', () => {
    withWorkspace((ws, file) => {
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      chmodSync(file, 0o644);
      utimesSync(file, new Date(1000), new Date(1000));
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      expect(statSync(file).mtimeMs).toBe(1000);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    });
  });

  it.each([
    ['an existing', true],
    ['a dangling', false],
  ])('writes through %s symlink and keeps the link', (_name, exists) => {
    withWorkspace((ws, file) => {
      const real = path.join(ws, 'shared', 'state.md');
      mkdirSync(path.dirname(real));
      if (exists) writeFileSync(real, '---\nenabled: true\n---\n');
      mkdirSync(path.dirname(file));
      symlinkSync(path.join('..', 'shared', 'state.md'), file);
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readFileSync(real, 'utf8')).toContain('socket: /x/a.sock');
      expect(readdirSync(path.dirname(real))).toEqual(['state.md']);
    });
  });

  const fail = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  it.each(['EACCES', 'EPERM', 'EROFS', 'EBUSY'])(
    'writes in place when the rename fails with %s',
    (code) => {
      withWorkspace((ws, file) => {
        writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
        const inode = statSync(file).ino;
        vi.mocked(renameSync).mockImplementationOnce(fail(code));
        writeLocalState(ws, { enabled: true, socket: '/x/b.sock' });
        expect(readLocalState(ws).socket).toBe('/x/b.sock');
        expect(statSync(file).ino).toBe(inode);
        expect(readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
      });
    },
  );

  // Only root can give a file to another owner.
  describe.runIf(process.getuid?.() === 0)('another user’s file', () => {
    const writeAsOther = (ws: string, file: string): void => {
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      chownSync(file, 999, 998);
    };

    it('keeps the owner and group', () => {
      withWorkspace((ws, file) => {
        writeAsOther(ws, file);
        writeLocalState(ws, { enabled: true, socket: '/x/b.sock' });
        expect(statSync(file)).toMatchObject({ uid: 999, gid: 998 });
        expect(statSync(file).mode & 0o777).toBe(0o600);
      });
    });

    it('writes in place when the owner cannot be kept', () => {
      withWorkspace((ws, file) => {
        writeAsOther(ws, file);
        const inode = statSync(file).ino;
        vi.mocked(chownSync).mockImplementationOnce(fail('EPERM'));
        writeLocalState(ws, { enabled: true, socket: '/x/b.sock' });
        expect(statSync(file)).toMatchObject({ ino: inode, uid: 999 });
        expect(readLocalState(ws).socket).toBe('/x/b.sock');
        expect(readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
      });
    });
  });

  it('resolves a relative link from the directory that really holds it', () => {
    withWorkspace((root, _file) => {
      const ws = path.join(root, 'ws');
      const dot = path.join(root, 'dot', 'claude');
      mkdirSync(ws);
      mkdirSync(dot, { recursive: true });
      symlinkSync(dot, path.join(ws, '.claude'));
      const real = path.join(root, 'dot', 'state.md');
      writeFileSync(real, '---\nenabled: true\n---\n');
      symlinkSync('../state.md', path.join(dot, 'agentmonitors.local.md'));
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      expect(readFileSync(real, 'utf8')).toContain('socket: /x/a.sock');
      expect(readdirSync(ws)).toEqual(['.claude']);
    });
  });

  it('keeps the old file and no temporary file when the rename fails', () => {
    withWorkspace((ws, file) => {
      writeLocalState(ws, { enabled: true, socket: '/x/a.sock' });
      vi.mocked(renameSync).mockImplementationOnce(() => {
        throw new Error('rename failed');
      });
      expect(() => {
        writeLocalState(ws, { enabled: true, socket: '/x/b.sock' });
      }).toThrow('rename failed');
      expect(readLocalState(ws).socket).toBe('/x/a.sock');
      expect(readdirSync(path.dirname(file))).toEqual([path.basename(file)]);
    });
  });
});

/** A copied directory must not reach the original's daemon (002 §10.2). */
describe('copied state file', () => {
  const withCopy = (
    write: (original: string) => void,
    run: (original: string, copy: string, root: string) => void,
  ): void => {
    const root = mkdtempSync(path.join(tmpdir(), 'agentmon-ls-'));
    try {
      const original = path.join(root, 'a');
      const copy = path.join(root, 'b');
      mkdirSync(original);
      write(original);
      cpSync(original, copy, { recursive: true });
      run(original, copy, root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
  const writeDerived = (ws: string): void => {
    const { socket, db } = workspacePaths(ws);
    writeLocalState(ws, { enabled: true, socket, db });
  };

  it('ignores derived paths recorded for another directory', () => {
    withCopy(writeDerived, (original, copy) => {
      expect(readLocalState(original).db).toBe(workspacePaths(original).db);
      const copied = readLocalState(copy);
      expect(copied.enabled).toBe(true);
      expect(copied.socket).toBeUndefined();
      expect(copied.db).toBeUndefined();
      writeDerived(copy);
      expect(readLocalState(copy).db).toBe(workspacePaths(copy).db);
    });
  });

  it('keeps them when the same directory is reached through a symlink', () => {
    withCopy(writeDerived, (original, _copy, root) => {
      const link = path.join(root, 'link');
      symlinkSync(original, link);
      const state = readLocalState(link);
      expect(state.db).toBe(workspacePaths(original).db);
      writeLocalState(link, state);
      expect(readLocalState(original)).toEqual(state);
    });
  });

  it.each([
    ['socket', 'db'],
    ['db', 'socket'],
  ] as const)(
    'keeps a hand-written %s in a copy and drops the derived %s',
    (custom, derived) => {
      withCopy(
        (ws) => {
          writeLocalState(ws, {
            enabled: true,
            ...workspacePaths(ws),
            [custom]: '/x/custom',
          });
        },
        (original, copy) => {
          expect(readLocalState(original)[derived]).toBe(
            workspacePaths(original)[derived],
          );
          expect(readLocalState(copy)[custom]).toBe('/x/custom');
          expect(readLocalState(copy)[derived]).toBeUndefined();
        },
      );
    },
  );

  it('drops a derived socket that was shortened to fit the limit', () => {
    vi.stubEnv('XDG_DATA_HOME', path.join(tmpdir(), 'x'.repeat(100)));
    try {
      withCopy(
        (ws) => {
          writeLocalState(ws, {
            enabled: true,
            socket: resolveSocketPath(workspacePaths(ws).socket),
            db: '/x/i.db',
          });
        },
        (original, copy) => {
          expect(readLocalState(original).socket).toBeDefined();
          expect(readLocalState(copy).socket).toBeUndefined();
          expect(readLocalState(copy).db).toBe('/x/i.db');
        },
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps hand-written paths, in a copy too', () => {
    const custom = { socket: '/x/a.sock', db: '/x/i.db' };
    withCopy(
      (ws) => {
        writeLocalState(ws, { enabled: true, ...custom });
      },
      (original, copy) => {
        expect(readLocalState(original)).toMatchObject(custom);
        expect(readLocalState(copy)).toMatchObject(custom);
      },
    );
  });

  it('trusts a file without the marker and adds it on the next write', () => {
    withCopy(
      (ws) => {
        const { socket, db } = workspacePaths(ws);
        const file = path.join(ws, '.claude', 'agentmonitors.local.md');
        mkdirSync(path.dirname(file));
        writeFileSync(
          file,
          `---\nenabled: true\nsocket: ${socket}\ndb: ${db}\n---\n`,
        );
      },
      (original, copy) => {
        const state = readLocalState(original);
        expect(state.db).toBe(workspacePaths(original).db);
        writeLocalState(original, state);
        expect(readLocalState(original).workspace).toBe(original);
        // A copy taken before the marker existed cannot be told apart, and a
        // write from it must not claim the original's paths as its own.
        writeLocalState(copy, readLocalState(copy));
        expect(readLocalState(copy).workspace).toBeUndefined();
      },
    );
  });
});
