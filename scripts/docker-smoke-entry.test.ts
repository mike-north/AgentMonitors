/** The root smoke command must resolve to the dedicated Vitest configuration. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');
const rootPackage = JSON.parse(
  readFileSync(resolve(root, 'package.json'), 'utf8'),
);
const cliPackage = JSON.parse(
  readFileSync(resolve(root, 'apps/cli/package.json'), 'utf8'),
);
const cliProject = JSON.parse(
  readFileSync(resolve(root, 'apps/cli/project.json'), 'utf8'),
);

const commandPoll = resolve(root, 'plugins/source-command-poll');
const commandPollPackage = JSON.parse(
  readFileSync(resolve(commandPoll, 'package.json'), 'utf8'),
);
const commandPollProject = JSON.parse(
  readFileSync(resolve(commandPoll, 'project.json'), 'utf8'),
);

it('selects the dedicated configuration through the root target', () => {
  expect(rootPackage.scripts['test:docker-smoke']).toBe(
    'NX_TUI=false nx run-many --target=test:docker-smoke --projects=@agentmonitors/cli,@agentmonitors/source-command-poll --parallel=1',
  );
  expect(cliPackage.scripts['test:docker-smoke']).toBe(
    'vitest run --config vitest.docker-smoke.config.ts',
  );
  expect(cliProject.targets['test:docker-smoke']).toEqual({ cache: false });
});

it('runs the command-poll watchdog suite uncached against built output', () => {
  expect(commandPollPackage.scripts['test:docker-smoke']).toBe(
    'vitest run --config vitest.docker-smoke.config.ts',
  );
  expect(commandPollProject.targets['test:docker-smoke']).toEqual({
    cache: false,
    dependsOn: ['^build', 'build'],
  });
});
