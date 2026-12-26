# Storage and migrations

The runtime keeps durable state in SQLite (better-sqlite3 with drizzle-orm). Connection setup,
permissions and migrations live in `libs/core/src/storage/`. Users upgrade in place, so a
database written by any released version must keep opening without losing events, snapshots or
per-session state. Bugs here outrank everything else in review.

## The rules that bite

- **Append a migration; never edit one.** `libs/core/src/storage/db.ts` holds an ordered
  `migrations` array recorded in the `agentmonitors_migrations` ledger. Every schema change adds
  the next numbered entry. A released migration is frozen, because databases already carry its
  ledger row. The ledger contract (one transaction per migration, concurrent openers, refusing a
  newer database) is in [002 §3.2](../../../../docs/specs/002-runtime-delivery.md); add your
  migration's description there.
- **Released shapes must still open.** `storage/db.released-shapes.test.ts` rebuilds the table
  layouts that released versions wrote, with rows in them. A change that alters an existing table
  extends those fixtures and proves the old rows survive.
- **Keep the write fence.** Migration 8 puts `fence_*` triggers on the tables that lock-unsafe
  releases write ([002 §3.2](../../../../docs/specs/002-runtime-delivery.md)). Dropping a table
  drops its triggers, so a migration that rebuilds one must recreate them. The empty `inbox_items`
  is there for the same reason: without it, those releases create an unfenced one.
- **Never open the database file yourself.** Closing any descriptor on it releases every POSIX
  lock this process holds, including SQLite's. That covers reads, copies, hashes and mode changes.
- **Permissions are part of the contract.** Database files are created and tightened to the
  local trust boundary in [002 §3.1](../../../../docs/specs/002-runtime-delivery.md).
  `db-permissions.test.ts` covers it; do not open a database by a path that bypasses `createDb`.
- **State is per workspace and per session.** Baselines, cursors and unread, claimed and
  acknowledged state belong to one session. Never share them across sessions unless the spec
  models it as a projection. Events project into lead sessions only.
- **Unread, claimed and acknowledged are different states.** Claiming never acknowledges
  ([002 §7](../../../../docs/specs/002-runtime-delivery.md)).

## What to test

- Fresh open, open at the current version (applies nothing), and an upgrade from every earlier
  version, in `db.migration.test.ts`.
- A failed migration leaves its starting version intact, and a retry completes it.
- Restart: close and reopen the store, or restart a real daemon in a serial integration test,
  and assert pending work, cursors and baselines are unchanged.
- No event loss across debounce, batching, compaction or restart. The materialization and
  crash-recovery scenarios in [004 §3.4](../../../../docs/specs/004-validation-testing.md) list
  what is already required.
