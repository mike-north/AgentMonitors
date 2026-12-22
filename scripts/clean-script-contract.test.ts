/**
 * Nothing in CI runs `pnpm clean`, so its scripts are pinned here (issue #443).
 * A package with an API Extractor config must remove `temp` as well as `dist`,
 * and the root command must clean every project and then reset Nx.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { API_EXTRACTOR_PACKAGE_DIRS } from './lib/api-extractor-packages.mjs';

const root = path.resolve(import.meta.dirname, '..');

function cleanScript(dir: string): unknown {
  return JSON.parse(readFileSync(path.join(root, dir, 'package.json'), 'utf8'))
    .scripts.clean;
}

it('finds the packages that use API Extractor', () => {
  expect(API_EXTRACTOR_PACKAGE_DIRS).toContain('libs/core');
});

it.each(API_EXTRACTOR_PACKAGE_DIRS)('%s cleans dist and temp', (dir) => {
  expect(cleanScript(dir)).toBe('rm -rf dist temp');
});

it('cleans every project and resets Nx from the root', () => {
  expect(cleanScript('.')).toBe(
    'NX_TUI=false nx run-many --target=clean --exclude=agentmonitors-workspace && NX_TUI=false nx reset',
  );
});
