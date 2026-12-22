# Maintainer Migration Notes

> **Status:** Supporting (non-normative)

This document explains how the previous single-page draft and the repository layout map to
the numbered internal spec set in `docs/specs/`. Nothing here is a requirement to preserve
the previous public-page structure.

## 1. Source-of-Truth Move

The previous implementation effort started from a detailed public website page
(`apps/website/src/pages/docs/specification.md`), which the site no longer carries. The canonical
implementation contract is now the numbered internal doc set in this directory:

- [000-principles.md](./000-principles.md)
- [001-monitor-definition.md](./001-monitor-definition.md)
- [002-runtime-delivery.md](./002-runtime-delivery.md)
- [003-source-plugins.md](./003-source-plugins.md)
- [004-validation-testing.md](./004-validation-testing.md)
- [005-cli-reference.md](./005-cli-reference.md)
- [006-agent-integration.md](./006-agent-integration.md)
- [007-agent-facing-interaction.md](./007-agent-facing-interaction.md)
- [008-reliability-process-hygiene.md](./008-reliability-process-hygiene.md)

plus the supporting [README.md](./README.md), [glossary.md](./glossary.md),
[roadmap.md](./roadmap.md), and [spec-changelog.md](./spec-changelog.md).

The public website pages should remain short summaries that point readers here as the
implementation source of truth. (Reconciling the website was intentionally deferred during
the authoring pass.)

## 2. Old Single-Page Sections to New Docs

Approximate mapping from the prior single-page draft:

| Previous topic                          | New home                                                 |
| --------------------------------------- | -------------------------------------------------------- |
| Why Agent Monitors exists               | [000-principles.md](./000-principles.md)                 |
| Monitor file layout and frontmatter     | [001-monitor-definition.md](./001-monitor-definition.md) |
| Runtime polling and scheduling          | [002-runtime-delivery.md](./002-runtime-delivery.md)     |
| Event persistence, sessions, hook state | [002-runtime-delivery.md](./002-runtime-delivery.md)     |
| Source contract and bundled sources     | [003-source-plugins.md](./003-source-plugins.md)         |
| Validation implications                 | [004-validation-testing.md](./004-validation-testing.md) |
| CLI commands                            | [005-cli-reference.md](./005-cli-reference.md)           |

## 3. Runtime delivery storage

`monitor_events` and `session_event_state` hold event history and per-session delivery state.
The replacement CLI commands `events list` and `events ack` go through the daemon, or use the
persisted store when none is running (`events ack` then needs `--event-ids`).

Migration 2 renames the retired `inbox_items` table to `legacy_inbox_items` in either database
location, even when empty. Rows written through the removed `InboxService` API stay in that table,
including their acknowledgement timestamps. Open the upgraded database in SQLite to read them.

```sql
SELECT * FROM legacy_inbox_items;
```

The name `legacy_inbox_items` is reserved for the archive. If the upgrade reports a conflict,
rename or recreate the named object in the reported database, preserving any dependents, then
reopen the database.

See the schema migration and mixed-version behavior in
[002 §3.2](./002-runtime-delivery.md#32-workspace-database-schema-versions-current).

## 4. Current Implementation Gaps That Must Stay Explicit

Do not smooth over these in explanatory docs. Each is tracked with a proof obligation in
[roadmap.md](./roadmap.md):

- `low` urgency is implemented even though some older public docs under-emphasize it.
- Third-party source-management commands remain placeholders (G4).
- The runtime drives `watch()` for sources that offer it, but no bundled source does yet.

Gaps G1–G3, G5 and G6 have shipped (see [roadmap.md](./roadmap.md)).

## 5. How To Update This Spec Set

1. Update the relevant numbered doc first.
2. Add one new entry file under [changelog/](./changelog/) (see [instructions](./spec-changelog.md)) if the change resolves ambiguity or
   alters an earlier statement.
3. Update or add tests that prove the changed rule ([004 §3](./004-validation-testing.md)).
4. Only then adjust public website summaries if needed.

`pnpm specs:changelog` concatenates entries into the ignored
`docs/specs/changelog/HISTORY.generated.md` view. Edit entry files, never that output.
