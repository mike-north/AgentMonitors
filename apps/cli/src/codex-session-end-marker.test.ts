/** Marker persistence isolates sessions and remains best effort on failures. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import {
  readCodexSessionEndMarker,
  writeCodexSessionEndMarker,
} from './codex-session-end-marker.js';

it('records and replaces only the matching workspace and host end marker', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-marker-'));
  try {
    const one = path.join(root, 'one');
    const two = path.join(root, 'two');
    writeCodexSessionEndMarker(one, '../same', 10);
    writeCodexSessionEndMarker(one, '../same', 20);
    writeCodexSessionEndMarker(one, '../same', 15);
    expect(readCodexSessionEndMarker(one, '../same')).toBe(20);
    expect(readCodexSessionEndMarker(one, 'other')).toBeUndefined();
    expect(readCodexSessionEndMarker(two, '../same')).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('does not throw when a marker cannot be written or read', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'codex-marker-fail-'));
  try {
    const file = path.join(root, 'not-a-directory');
    writeFileSync(file, 'file');
    expect(() => writeCodexSessionEndMarker(file, 'session', 10)).not.toThrow();
    expect(readCodexSessionEndMarker(file, 'session')).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
