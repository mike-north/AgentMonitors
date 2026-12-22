/**
 * The README, LICENSE file and every manifest must state the same license.
 * The README once said UNLICENSED while everything else said MIT (issue #289).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PACKAGE_DIRS, REPO_ROOT } from './publish-release-packages.mjs';

function read(file: string): string {
  return readFileSync(path.join(REPO_ROOT, file), 'utf8');
}

it('states MIT in the README and links to the LICENSE file', () => {
  const section = read('README.md').split(/^## License$/m)[1];
  expect(section).toMatch(/^\s*MIT\. See \[LICENSE\]\(LICENSE\)/);
});

it('has the MIT text in the LICENSE file', () => {
  expect(read('LICENSE')).toMatch(/^MIT License\n/);
});

it.each(['.', ...PACKAGE_DIRS])('%s/package.json states MIT', (dir) => {
  expect(JSON.parse(read(path.join(dir, 'package.json'))).license).toBe('MIT');
});
