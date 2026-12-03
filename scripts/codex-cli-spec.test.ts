/** The CLI reference describes the Codex setup and diagnostic surface. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

it('documents Codex bootstrap, host mode and the setup check exit effect', () => {
  const text = readFileSync(
    path.resolve('docs/specs/005-cli-reference.md'),
    'utf8',
  );
  expect(text).toMatch(/bootstrap summary.*Codex SessionStart/i);
  expect(text).toMatch(/hostMode.*cause.*fix/);
  expect(text).toMatch(/codex-workspace-hooks.*non-zero/i);
  expect(text).toMatch(/Exit codes:[^\n]*linked worktree[^\n]*non-zero/i);
  for (const file of [
    'apps/website/src/pages/docs/agent-integration.md',
    'apps/website/public/skill.md',
  ]) {
    const guide = readFileSync(path.resolve(file), 'utf8');
    expect(guide).toMatch(
      /linked worktree[\s\S]*main checkout[\s\S]*\.codex[\s\S]*init --enable-only/i,
    );
    expect(guide).toMatch(
      /manual wiring[^\n]*ordinary[^\n]*init --enable-only/i,
    );
  }
});
