/**
 * Guards the production deploy in `.github/workflows/deploy-website.yml`.
 * The website's typecheck and tests must run before the deploy (issue #286),
 * and the deploy must be a remote Vercel build. `vercel build` output refers to
 * files in the repo-root pnpm store, so deploying it with `--prebuilt`, or
 * passing `.vercel/output` between jobs, breaks production.
 *
 * Parsed with `yaml`, not `js-yaml`, which reads the bare `on:` key as `true`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';

interface IStep {
  readonly run?: string;
  readonly uses?: string;
  readonly if?: unknown;
  readonly 'continue-on-error'?: unknown;
}

const workflow: {
  readonly on: { readonly push: { readonly paths: readonly string[] } };
  readonly jobs: Record<string, { readonly steps: readonly IStep[] }>;
} = parse(
  readFileSync(
    path.resolve(
      import.meta.dirname,
      '../.github/workflows/deploy-website.yml',
    ),
    'utf8',
  ),
);

it('validates the site, then deploys it with a remote build, in one job', () => {
  expect(Object.keys(workflow.jobs)).toEqual(['deploy']);
  const { deploy } = workflow.jobs;
  const { steps } = deploy;
  expect(steps.flatMap((step) => step.run ?? [])).toEqual([
    'pnpm install --frozen-lockfile',
    'pnpm --filter @agentmonitors/website check',
    'pnpm --filter @agentmonitors/website test',
    expect.stringMatching(/^npm install --global vercel@\d+$/),
    'vercel deploy --prod --yes --cwd apps/website',
  ]);
  for (const item of [deploy, ...steps]) {
    expect(item).not.toHaveProperty('if');
    expect(item).not.toHaveProperty('continue-on-error');
  }
  for (const step of steps) {
    expect(step.uses ?? '').not.toMatch(/(upload|download)-artifact/);
  }
});

it('deploys when the site or a shared input that can change it is pushed', () => {
  expect(workflow.on.push.paths).toEqual(
    expect.arrayContaining([
      'apps/website/**',
      'pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'package.json',
    ]),
  );
});
