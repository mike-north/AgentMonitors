/**
 * API report validation consumes declarations owned by build. These checks guard
 * the command, resolved Extractor configuration and task ordering together so a
 * report check cannot become a second writer of published declarations.
 */
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import path from 'node:path';
import { ExtractorConfig } from '@microsoft/api-extractor';
import { describe, expect, it } from 'vitest';
import { API_EXTRACTOR_PACKAGE_DIRS } from './lib/api-extractor-packages.mjs';
import { PACKAGE_DIRS } from './publish-release-packages.mjs';

const root = path.resolve(import.meta.dirname, '..');

/** Read workspace configuration without relying on the caller's directory. */
function readJson(relativePath: string) {
  return JSON.parse(readFileSync(path.join(root, relativePath), 'utf8'));
}

describe('API report build ownership', () => {
  it('rejects a candidate folder that aliases the tracked report folder', () => {
    const fixture = mkdtempSync(
      path.join(
        process.env.AGENTMONITORS_TEST_TEMP_ROOT ?? root,
        'report-alias-',
      ),
    );
    try {
      const tracked = path.join(root, 'libs/core/api-report');
      const alias = path.join(fixture, 'alias');
      symlinkSync(tracked, alias, 'dir');
      expect(() =>
        assertDistinctReports(
          path.join(tracked, 'core.api.md'),
          path.join(alias, 'core.api.md'),
        ),
      ).toThrow();
      expect(() =>
        assertDistinctReports(
          path.join(tracked, 'future', 'core.api.md'),
          path.join(alias, 'future', 'core.api.md'),
        ),
      ).toThrow();
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
  it.each([
    ['check:api-report', ''],
    ['fix:api-report', ' --parallel=1'],
  ])('runs %s in every package from the root command', (target, suffix) => {
    expect(readJson('package.json').scripts[target]).toBe(
      `NX_TUI=false nx run-many --target=${target} --exclude=agentmonitors-workspace${suffix}`,
    );
  });

  it('covers every published library', () => {
    expect(API_EXTRACTOR_PACKAGE_DIRS).toEqual(
      PACKAGE_DIRS.filter((dir) => !dir.startsWith('apps/')).sort(),
    );
  });

  it('describes build and report ownership in the command summary', () => {
    const summary = readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
      .split('\n')
      .find((line) => line.startsWith('pnpm fix:api-report '));
    expect(summary).toContain('reports');
    expect(summary).not.toContain('rollups');
  });

  it.each(API_EXTRACTOR_PACKAGE_DIRS)(
    '%s checks existing declarations without emitting rollups',
    (dir) => {
      const pkg = readJson(`${dir}/package.json`);
      // The build rollup uses its own config, so it can never rewrite the
      // checked-in report before check:api-report reads it (issue #285).
      expect(pkg.scripts.build).toBe(
        'tsup && tsc -p tsconfig.build.json && api-extractor run --local --verbose -c api-extractor.build.json',
      );
      expect(pkg.scripts['check:api-report']).toBe(
        'api-extractor run --verbose -c api-extractor.report.json',
      );
      expect(pkg.scripts['fix:api-report']).toBe(
        'api-extractor run --local -c api-extractor.report.json',
      );
      const report = reportConfig(dir, 'report');
      expect(report.apiReportEnabled).toBe(true);
      expect(report.rollupEnabled).toBe(false);
      expect(report.reportFilePath).toBe(
        path.join(
          root,
          dir,
          'api-report',
          `${pkg.name.split('/').pop()}.api.md`,
        ),
      );
      assertDistinctReports(report.reportFilePath, report.reportTempFilePath);
      const candidateFromDist = path.relative(
        resolveExistingAncestor(path.join(root, dir, 'dist')),
        resolveExistingAncestor(report.reportTempFilePath),
      );
      expect(candidateFromDist.startsWith(`..${path.sep}`)).toBe(true);
      const build = reportConfig(dir, 'build');
      expect(build.apiReportEnabled).toBe(false);
      expect(build.rollupEnabled).toBe(true);
      expect(build.publicTrimmedFilePath).toBe(
        path.join(root, dir, 'dist/public.d.ts'),
      );
    },
  );

  it.each(['check:api-report', 'fix:api-report'])(
    'orders %s after its own build and upstream builds',
    (target) => {
      expect(readJson('nx.json').targetDefaults[target].dependsOn).toEqual([
        'build',
        '^build',
      ]);
    },
  );

  it('allows concurrent report checks in both workspace entry points', () => {
    const scripts = readJson('package.json').scripts;
    expect(scripts['check:api-report']).not.toContain('--parallel=1');
    const reportLeg = scripts.affected
      .split('&&')
      .find((leg: string) => leg.includes('-t check:api-report'));
    expect(reportLeg).toBeDefined();
    expect(reportLeg).not.toContain('--parallel=1');
  });
});

/** A candidate must not overwrite the tracked report before comparison. */
function assertDistinctReports(tracked: string, candidate: string): void {
  expect(resolveExistingAncestor(candidate)).not.toBe(
    resolveExistingAncestor(tracked),
  );
}

/** Resolve aliases even when the final report or its parent has not been created. */
function resolveExistingAncestor(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = path.dirname(filePath);
    if (parent === filePath) throw error;
    return path.join(resolveExistingAncestor(parent), path.basename(filePath));
  }
}

/** Resolve inherited settings without requiring build artifacts for a config-only test. */
function reportConfig(dir: string, mode: 'report' | 'build'): ExtractorConfig {
  const configPath = path.join(root, dir, `api-extractor.${mode}.json`);
  return ExtractorConfig.prepare({
    configObject: ExtractorConfig.loadFile(configPath),
    configObjectFullPath: configPath,
    packageJsonFullPath: path.join(root, dir, 'package.json'),
    ignoreMissingEntryPoint: true,
  });
}
