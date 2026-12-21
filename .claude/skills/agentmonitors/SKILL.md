---
name: agentmonitors
description: Use when changing code, tests, specs or packaging in the Agent Monitors repo. Routes each kind of change (behavior, storage, sources, adapters, daemon) to the checks and docs it needs.
---

# Working on Agent Monitors

`AGENTS.md` is loaded every session and holds what every change needs: the pipeline, the
invariants and the core commands. `CONTRIBUTING.md` holds setup, the full command list, PR rules
and release mechanics. The specs under `docs/specs/` are the contract. This skill adds the
task-specific routing that is too long for `AGENTS.md`: what a given kind of change has to touch,
and which checks prove it. It links to those files rather than repeating them.

## Before you start

1. Find the spec that owns the behavior (relevance map in `AGENTS.md`, reading order in
   `docs/specs/README.md`). Check whether the rule you need is marked _current_ or _target_:
   a _target_ rule describes intended behavior the code may not have yet.
2. Read the existing tests next to the code you will change. Most modules have a sibling
   `*.test.ts`, and many spec sections name the test file that enforces them.
3. Load the reference below that matches your change. Several can apply at once.

## References

| Reference path                                                               | Load when                                                                                                            |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| [references/behavior-changes.md](references/behavior-changes.md)             | Your change alters what a published package does, its public types, or anything a spec describes                     |
| [references/choosing-checks.md](references/choosing-checks.md)               | Deciding which tests and checks to run before pushing, or a check fails for a reason that looks environmental        |
| [references/storage-and-migrations.md](references/storage-and-migrations.md) | Touching `libs/core/src/storage/`, the SQLite schema, or any durable state (events, projections, cursors, receipts)  |
| [references/source-plugins.md](references/source-plugins.md)                 | Changing a `plugins/source-*` package, the source contract, or adding a new bundled source                           |
| [references/adapters-and-delivery.md](references/adapters-and-delivery.md)   | Changing host adapters, hook or channel transports, delivery lifecycles, or the `agent-plugins/agentmonitors` plugin |
| [references/daemon-and-processes.md](references/daemon-and-processes.md)     | Changing the daemon, IPC, spawned processes, cleanup, or any test that starts a real process                         |

## Done means

- The behavior, its spec and its tests agree, in the same PR.
- The checks for your change pass (see `references/choosing-checks.md`), and `pnpm verify` passes
  before you push. Say plainly in the PR which checks you ran and which were skipped, such as a
  Docker smoke that recorded a skip.
- The PR follows the rules in `CONTRIBUTING.md#pull-requests`.

## Keeping this skill current

This skill is committed to a public repository and is read by outside contributors. Keep it to
what anyone who clones the repo can see and use. When a fact here is also stated in `AGENTS.md`,
`CONTRIBUTING.md` or a spec, link to it instead of copying it. When a topic outgrows a few lines,
give it its own file under `references/` and add a row to the table above.
