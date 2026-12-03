/**
 * Tests for the workspace `clean` script contract guard (issue #443).
 *
 * Before this guard existed, nothing in CI ever invoked `pnpm clean` (it
 * has no build/type-check/test side effect that any other check could
 * catch), so the contract had zero regression protection: a package's
 * `clean` script could silently regress to a `dist`-only `rm -rf` (losing
 * the api-extractor `temp/` scratch-dir cleanup), or the root `clean`
 * script could lose its `nx reset` step or its `NX_TUI=false` scoping,
 * and nothing would fail.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REPO_ROOT,
  ROOT_PACKAGE_JSON_PATH,
  WORKSPACE_ROOT_PROJECT_NAME,
  assertPackageCleanRemovesDistAndTemp,
  assertRootCleanRunsWorkspaceCleanAndReset,
  findApiExtractorPackageDirs,
} from './clean-script-contract.mjs';

describe('findApiExtractorPackageDirs', () => {
  it('discovers every real, on-disk package with an api-extractor config pair', () => {
    const found = findApiExtractorPackageDirs();
    // Not a hardcoded expectation of "the six package names" — just proof
    // that discovery actually finds something, and that it excludes both
    // the repo root (which carries the shared base config but no scripts
    // of its own) and a package with no api-extractor configs at all.
    expect(found.length).toBeGreaterThan(0);
    expect(found).toContain('libs/core');
    expect(found).not.toContain('.');
    expect(found).not.toContain('apps/cli');
  });

  it('does not descend into ignored directories (sanity: no node_modules hits)', () => {
    const found = findApiExtractorPackageDirs();
    expect(found.some((dir) => dir.includes('node_modules'))).toBe(false);
  });
});

type CleanScriptCase<Script = string> =
  | [verdict: 'accepts', script: Script, diagnostic: null]
  | [verdict: 'rejects', script: Script, diagnostic: RegExp];

type PackageCleanScriptCase = [
  ...CleanScriptCase<string | undefined>,
  fixture?: { label: string; additionalScripts: Record<string, string> },
];

const packageCleanCases: PackageCleanScriptCase[] = [
  ['rejects', 'rm -rf dist', /must also remove "temp"/],
  // The scaffolded package has the same clean script alongside api-extractor scripts.
  [
    'rejects',
    'rm -rf dist',
    /must also remove "temp"/,
    {
      label: 'plugins/source-hypothetical-future',
      additionalScripts: {
        'check:api-report': 'api-extractor run -c api-extractor.report.json',
        build: 'tsup && api-extractor run -c api-extractor.build.json',
      },
    },
  ],
  ['rejects', undefined, /is missing a "clean" script/],
  ['rejects', 'rm -rf temp', /must remove "dist"/],
  ['rejects', 'echo not a real clean', /must run `rm -rf`/],
  ['accepts', 'rm -rf dist temp', null],
  ['accepts', 'rm -rf dist && rm -rf temp', null],
  ['rejects', 'rm -rf dist || rm -rf temp', /must also remove "temp"/],
  ['rejects', 'rm -rf dist ||\nrm -rf temp', /must also remove "temp"/],
  ['accepts', 'rm -rf dist || echo recovering && rm -rf temp', null],
  ['rejects', 'exit 1 && rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -rf dist temp & echo done', /must run `rm -rf`/],
  ['rejects', 'rm -rf dist temp#suffix', /must also remove "temp"/],
  ['rejects', 'echo "prefix \\" && rm -rf dist temp"', /must run `rm -rf`/],
  ['rejects', 'echo prefix\\; rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -rf dist ||\\\n  rm -rf temp', /must also remove "temp"/],
  ['rejects', 'rm -rf dist # && rm -rf temp', /must also remove "temp"/],
  ['rejects', "echo 'prefix; rm -rf dist temp; suffix'", /must run `rm -rf`/],
  ['rejects', 'rm -rf-old dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -rf dist temp &', /must run `rm -rf`/],
  ['rejects', 'exit 0 && rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -rf dist temp && echo done & echo next', /must run `rm -rf`/],
  [
    'rejects',
    'flag=--help; rm -rf "$flag" dist temp',
    /unsupported shell construct/,
  ],
  ['rejects', 'rm -rf dist temp "', /unterminated/],
  ['rejects', '&& rm -rf dist temp', /dangling "&&"/],
  ['rejects', 'rm -rf dist temp &&', /dangling "&&"/],
  ['rejects', 'exit 0; rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', 'X=1 exit 0 && rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', '/usr/bin/false && rm -rf dist temp', /must run `rm -rf`/],
  ['accepts', 'exit 0 & rm -rf dist temp', null],
  ['accepts', 'exit 0 && true & rm -rf dist temp', null],
  ['rejects', '; rm -rf dist temp', /dangling ";"/],
  ['rejects', 'true &&; rm -rf dist temp', /"&&" immediately followed by ";"/],
  ['rejects', 'rm -rf dist temp < /nonexistent', /unsupported shell construct/],
  ['rejects', 'rm -rf dist temp;;', /multiple statement separators/],
  [
    'rejects',
    'rm -rf dist temp; && true',
    /not immediately preceded by a command/,
  ],
  [
    'rejects',
    'rm -rf dist temp\n&& true',
    /not immediately preceded by a command/,
  ],
  ['rejects', 'if false; then\nrm -rf dist temp\nfi', /reserved word/],
  ['rejects', 'exec /usr/bin/false; rm -rf dist temp', /must run `rm -rf`/],
  ['accepts', 'exec /usr/bin/false & rm -rf dist temp', null],
  ['rejects', '/bin/sh -c "exit 1" && rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -rf dist temp\rjunk', /must also remove "temp"/],
  ['rejects', 'rm nonexistentfile && rm -rf dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -q && rm -rf dist temp', /must run `rm -rf`/],
  [
    'rejects',
    'rm -rf dist | false && rm -rf temp',
    /unsupported shell construct/,
  ],
  ['accepts', 'FOO=bar rm -rf dist temp', null],
  ['accepts', 'rm -rf -- dist temp', null],
  ['rejects', 'rm -rf --help dist temp', /must run `rm -rf`/],
  ['rejects', 'rm -rf --version dist temp', /must run `rm -rf`/],
];

describe('assertPackageCleanRemovesDistAndTemp', () => {
  it.each(packageCleanCases)(
    '%s %j (case %$)',
    (...[verdict, script, diagnostic, fixture]) => {
      const scripts = { ...fixture?.additionalScripts };
      if (script !== undefined) {
        scripts.clean = script;
      }
      const check = () =>
        assertPackageCleanRemovesDistAndTemp(
          { scripts },
          fixture?.label ?? 'test-package',
        );

      if (verdict === 'accepts') {
        expect(check).not.toThrow();
      } else {
        expect(check).toThrow(diagnostic);
      }
    },
  );

  // The real proof: every actual, on-disk package discovered by
  // `findApiExtractorPackageDirs` must satisfy the contract. If any future
  // package's `clean` script drifts back to a `dist`-only shape, this
  // fails — closing the exact gap #443 shipped without: nothing else in
  // CI pins this per package.
  it.each(findApiExtractorPackageDirs())(
    'accepts the real, on-disk clean script for %s',
    (packageDir) => {
      const pkg: unknown = JSON.parse(
        readFileSync(join(REPO_ROOT, packageDir, 'package.json'), 'utf8'),
      );
      expect(() =>
        assertPackageCleanRemovesDistAndTemp(
          pkg as Parameters<typeof assertPackageCleanRemovesDistAndTemp>[0],
          packageDir,
        ),
      ).not.toThrow();
    },
  );
});

const runWorkspaceClean =
  'NX_TUI=false nx run-many --target=clean --exclude=agentmonitors-workspace';
const resetNx = 'NX_TUI=false nx reset';

const rootCleanCases: CleanScriptCase[] = [
  ['rejects', resetNx, /must invoke `nx run-many --target=clean`/],
  [
    'rejects',
    `NX_TUI=false nx run-many --target=clean && ${resetNx}`,
    new RegExp(`must exclude\\s+"${WORKSPACE_ROOT_PROJECT_NAME}"`),
  ],
  ['rejects', `${runWorkspaceClean}2 && ${resetNx}`, /must exclude/],
  [
    'rejects',
    `nx run-many --target=clean --exclude=agentmonitors-workspace && ${resetNx}`,
    /`nx run-many --target=clean` invocation must itself be scoped/,
  ],
  ['rejects', runWorkspaceClean, /must also run `nx reset`/],
  [
    'rejects',
    `${resetNx} && ${runWorkspaceClean}`,
    /must run `nx reset` AFTER/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} && nx reset`,
    /`nx reset` invocation must itself be scoped/,
  ],
  ['accepts', `${runWorkspaceClean} && ${resetNx}`, null],
  [
    'accepts',
    `NX_TUI=false nx run-many --target=clean --exclude=website --exclude=agentmonitors-workspace && ${resetNx}`,
    null,
  ],
  [
    'accepts',
    `NX_TUI=false nx run-many --target=clean,other --exclude=agentmonitors-workspace && ${resetNx}`,
    null,
  ],
  [
    'rejects',
    `echo noop || ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  ['rejects', `${runWorkspaceClean} || ${resetNx}`, /must also run `nx reset`/],
  [
    'rejects',
    `NX_TUI=false nx run-many --target=clean-old --exclude=agentmonitors-workspace && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean}-old && ${resetNx}`,
    new RegExp(`must exclude\\s+"${WORKSPACE_ROOT_PROJECT_NAME}"`),
  ],
  [
    'rejects',
    `${runWorkspaceClean} && ${resetNx}-old`,
    /must also run `nx reset`/,
  ],
  [
    'rejects',
    `false && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} ||\\\n ${resetNx}`,
    /must also run `nx reset`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} # && ${resetNx}`,
    /must also run `nx reset`/,
  ],
  [
    'rejects',
    `echo '${runWorkspaceClean} && ${resetNx}'`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} --help && ${resetNx} --help`,
    /must invoke `nx run-many --target=clean`/,
  ],
  ['accepts', `${runWorkspaceClean} || echo recovering && ${resetNx}`, null],
  [
    'rejects',
    `exit 1 && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} & echo done\n${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean}#suffix\n${resetNx}`,
    new RegExp(`must exclude\\s+"${WORKSPACE_ROOT_PROJECT_NAME}"`),
  ],
  [
    'rejects',
    `echo "prefix \\" ${runWorkspaceClean} && ${resetNx}"`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} "--help" && ${resetNx} "--help"`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `exit 0 && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} && echo done & ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `flag=--help; ${runWorkspaceClean} "$flag" && ${resetNx}`,
    /unsupported shell construct/,
  ],
  ['rejects', `${runWorkspaceClean} && ${resetNx} "`, /unterminated/],
  ['rejects', `&& ${runWorkspaceClean} && ${resetNx}`, /dangling "&&"/],
  ['rejects', `${runWorkspaceClean} && ${resetNx} &&`, /dangling "&&"/],
  [
    'rejects',
    `exit 0; ${runWorkspaceClean}; ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `X=1 exit 0 && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `/usr/bin/false && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  ['accepts', `exit 0 & ${runWorkspaceClean} && ${resetNx}`, null],
  ['accepts', `exit 0 && true & ${runWorkspaceClean} && ${resetNx}`, null],
  ['rejects', `; ${runWorkspaceClean} && ${resetNx}`, /dangling ";"/],
  [
    'rejects',
    `true &&; ${runWorkspaceClean} && ${resetNx}`,
    /"&&" immediately followed by ";"/,
  ],
  [
    'rejects',
    `${runWorkspaceClean} < /nonexistent && ${resetNx}`,
    /unsupported shell construct/,
  ],
  [
    'rejects',
    `${runWorkspaceClean};; ${resetNx}`,
    /multiple statement separators/,
  ],
  [
    'rejects',
    `${runWorkspaceClean}; && ${resetNx}`,
    /not immediately preceded by a command/,
  ],
  [
    'rejects',
    `${runWorkspaceClean}\n&& ${resetNx}`,
    /not immediately preceded by a command/,
  ],
  [
    'rejects',
    `exec /usr/bin/false; ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  [
    'rejects',
    `/bin/sh -c "exit 1" && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  ['rejects', `${runWorkspaceClean}\rsuffix && ${resetNx}`, /must exclude/],
  [
    'rejects',
    `nx run-many --target=nonexistent-target && ${runWorkspaceClean} && ${resetNx}`,
    /must invoke `nx run-many --target=clean`/,
  ],
  ['accepts', `${runWorkspaceClean} && ${resetNx} && ${resetNx}`, null],
  [
    'rejects',
    `${runWorkspaceClean} | false && ${resetNx}`,
    /unsupported shell construct/,
  ],
];

describe('assertRootCleanRunsWorkspaceCleanAndReset', () => {
  it.each(rootCleanCases)('%s %j', (verdict, script, diagnostic) => {
    const check = () =>
      assertRootCleanRunsWorkspaceCleanAndReset({ scripts: { clean: script } });

    if (verdict === 'accepts') {
      expect(check).not.toThrow();
    } else {
      expect(check).toThrow(diagnostic);
    }
  });

  // The real proof: the actual, on-disk root package.json.
  it('accepts the real, on-disk root package.json', () => {
    const pkg: unknown = JSON.parse(
      readFileSync(ROOT_PACKAGE_JSON_PATH, 'utf8'),
    );
    expect(() =>
      assertRootCleanRunsWorkspaceCleanAndReset(
        pkg as Parameters<typeof assertRootCleanRunsWorkspaceCleanAndReset>[0],
      ),
    ).not.toThrow();
  });
});
