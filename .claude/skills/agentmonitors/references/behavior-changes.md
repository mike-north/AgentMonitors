# Behavior changes: what one PR has to carry

A change to what Agent Monitors does is not finished when the code works. The spec, the tests,
the release notes and the public API report all move together in the same PR.

## Order of work

The drift process in [004 §5](../../../../docs/specs/004-validation-testing.md) sets the order:

1. **Spec first.** Edit the numbered doc that owns the behavior. Keep _current_ and _target_
   explicit: if you implement a _target_ rule, relabel it _current_; if you only describe intent,
   leave it _target_. Every substantive change answers the five questions in
   [004 §6](../../../../docs/specs/004-validation-testing.md).
2. **Changelog entry.** Add one new file under `docs/specs/changelog/` named
   `YYYY-MM-DD-descriptive-slug.md`. The format is in
   [spec-changelog.md](../../../../docs/specs/spec-changelog.md). `pnpm check:spec-changelog`
   validates it. Never edit or commit `HISTORY.generated.md`.
3. **Tests.** Write expected values from the spec, not by capturing current output
   ([004 §4](../../../../docs/specs/004-validation-testing.md)). Assert the fields the spec
   defines; snapshot-only tests are too weak here. Use fake timers for debounce and settle
   windows. A bug fix ships a regression test that fails before the fix.
4. **Code.**
5. **Website last, if at all.** `apps/website` explains and may lag; the specs win when they
   disagree. Update it only when a user-facing page is now wrong.

## Changesets

Run `pnpm changeset` for any change to a published package's behavior or public types, and list
every package whose behavior changed. Write the summary for someone upgrading: what they will
notice, and what keeps working. `.changeset/` has many examples.

- `minor` for new behavior or new public API, `patch` for fixes and internal changes that users
  can observe.
- Never `major`: the pre-commit hook rejects it. A breaking change needs an issue that authorizes
  it and a maintainer to land it.
- Docs-only, test-only and repo-tooling changes need no changeset.

## Public API reports

`@agentmonitors/core` and every `plugins/source-*` package have a checked-in API report under
`api-report/`. If you add, remove or change an export, run `pnpm fix:api-report` and commit the
diff. CI's `check:api-report` fails on any drift. Mark anything that must stay out of the public
surface `@internal`, and keep exported types declaration-rollup friendly (the build rolls them up
with API Extractor). `CONTRIBUTING.md` explains why the build and report configs are split.

## CLI surface

The CLI is a thin wrapper over core: it must not invent behavior the core does not define (AP6 in
[000](../../../../docs/specs/000-principles.md)). A new or changed command belongs in
[005](../../../../docs/specs/005-cli-reference.md), and CLI tests spawn the built bundle
(`apps/cli/src/commands/cli.integration.test.ts` shows the pattern).

## Terminology

Use the terms in [glossary.md](../../../../docs/specs/glossary.md). If a change needs a new
user-facing term, or changes what an existing one means, raise it in the issue or PR before
writing it into specs, help text or the website.
