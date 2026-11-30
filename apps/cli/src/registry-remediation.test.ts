/** Registry advice must not suggest changing a symlink target or a non-directory. */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { registryFailureAdvice } from './registry-remediation.js';

it.skipIf(process.platform === 'win32')(
  'names a mode repair only for an owned non-private directory',
  () => {
    const root = mkdtempSync(path.join(tmpdir(), 'registry-advice-'));
    try {
      const dir = path.join(root, 'dir');
      const link = path.join(root, 'link');
      const file = path.join(root, 'file');
      mkdirSync(dir, { mode: 0o700 });
      chmodSync(dir, 0o755);
      symlinkSync(dir, link);
      writeFileSync(file, 'x');
      expect(registryFailureAdvice(dir).remediation).toContain('chmod 700');
      expect(registryFailureAdvice(dir).mode).toBe('0755');
      expect(registryFailureAdvice(link).remediation).toContain('symlink');
      expect(registryFailureAdvice(link).remediation).not.toContain('chmod');
      expect(registryFailureAdvice(file).remediation).toContain(
        'not a directory',
      );
      expect(registryFailureAdvice(file).remediation).not.toContain('chmod');
      const inaccessible = registryFailureAdvice(dir, () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      });
      expect(inaccessible.remediation).toContain('access');
      expect(inaccessible.remediation).not.toContain('chmod');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
