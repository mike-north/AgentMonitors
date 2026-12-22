# Source plugins

Each bundled source is its own published package under `plugins/source-*`. The contract is in
[003](../../../../docs/specs/003-source-plugins.md).

## The split to keep

A source decides **how** to observe and owns its own change-detection state (`nextState`). The
runtime decides **when** to run, and owns notify timing, persistence, diffing, projection and
delivery. Concretely:

- Return snapshots, not diffs. The runtime is the only diff producer
  ([003 §2.5](../../../../docs/specs/003-source-plugins.md)).
- Return raw facts. The runtime computes derived facts ([003 §2.7](../../../../docs/specs/003-source-plugins.md)).
- An `objectKey` is a stable identity, not a headline ([003 §2.8](../../../../docs/specs/003-source-plugins.md)).
- No debounce, throttle, retry scheduling or delivery logic inside a source.
- A stateful source may return no observations on its first call while it stores a baseline
  ([003 §2.4](../../../../docs/specs/003-source-plugins.md)).
- `watch()` must stop promptly when `context.signal` aborts.

The code still says `scopeSchema` and "scope" where monitor files now say `watch:`. They are the
same thing; renaming the identifiers would break plugin authors, so leave them.

## Changing an existing source

1. Update its section in 003 and its `README.md`.
2. Keep `scopeSchema` in step with what `observe()` accepts. `agentmonitors validate`,
   `monitor test` and the runtime all check monitor config against it.
3. If the package's exports change, run `pnpm fix:api-report` and commit the report.
4. Add a changeset for the package, and for `@agentmonitors/cli` if users will notice.

## Adding a bundled source

CI catches some omissions but not all of them, so go through the whole list:

- A new `plugins/source-<name>/` package, modeled on an existing one (`package.json` with the
  standard `publishConfig`, `engines`, `repository`, `bugs` and `homepage`; `README.md`; `LICENSE`;
  `CHANGELOG.md` with `# <name>` / `## 0.0.0` / `- Initial release.`; the two API Extractor
  configs and an `api-report/`).
- A path mapping in `tsconfig.base.json`.
- An entry in `PACKAGE_DIRS` in `scripts/publish-release-packages.mjs`.
- The release-collateral path filter in `.github/workflows/ci.yml`.
- An entry in `SOURCE_PLUGINS` in `scripts/test-standalone-consumer.mjs`, with a smoke assertion.
- Registration in `apps/cli/src/sources.ts` and a dependency in `apps/cli/package.json`.
- The project in the host-facility list in `scripts/nx-cache-contract.test.ts`, so its test cache
  hashes the test-isolation boundary.
- A section in 003, a changelog entry, and a changeset.

Adding a new source is a product change, so open an issue to agree on it before building one.
